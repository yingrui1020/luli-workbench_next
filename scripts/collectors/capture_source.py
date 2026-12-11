import copy,datetime,hashlib,json,os,re,shutil,subprocess,sys,time,urllib.parse,xml.etree.ElementTree as ET
from parse_sources import expand_sheet_merges,normalize,sheet_blocks
from html_source import archive_html,attach_html

ENV=dict(os.environ,LARKSUITE_CLI_NO_UPDATE_NOTIFIER='1',LARKSUITE_CLI_NO_SKILLS_NOTIFIER='1')
LARK_BIN=os.environ.get('LULI_LARK_BIN') or shutil.which('lark-cli') or '/opt/homebrew/bin/lark-cli'
COMMANDS=[]
class ReadError(RuntimeError):
    def __init__(self,error,exit_code):
        error=error if isinstance(error,dict) else {'message':error if isinstance(error,str) else '飞书读取失败'}
        self.safe_error={'exit':exit_code}
        for container in (error,error.get('detail')):
            if not isinstance(container,dict):continue
            for key in ('code','type','subtype','request_id','log_id','missing_scopes'):
                value=container.get(key)
                if key=='code' and (type(value) is int or isinstance(value,str) and re.fullmatch(r'[0-9]{1,16}',value)):self.safe_error[key]=value
                elif key in ('type','subtype','request_id','log_id') and isinstance(value,str) and re.fullmatch(r'[a-zA-Z0-9_.:-]{1,256}',value):self.safe_error[key]=value
                elif key=='missing_scopes' and key in container:
                    scopes=value if isinstance(value,list) else [value]
                    self.safe_error[key]=[scope for scope in scopes if isinstance(scope,str) and re.fullmatch(r'[a-z][a-z0-9_]*:[a-z0-9_:.*-]+',scope)]
        message=error.get('message','飞书读取失败')
        if not isinstance(message,str):message='飞书读取失败（错误正文不是字符串）'
        message=re.sub(r'(?i)\bBearer\s+[^\s"\']+','Bearer [REDACTED]',str(message))
        message=re.sub(r'(?i)(\b(?:access[_-]?token|refresh[_-]?token|app[_-]?secret|cookie|authorization|password)\b\s*[:=]\s*)(["\'])(.*?)\2',r'\1[REDACTED]',message)
        message=re.sub(r'(?i)(\b(?:access[_-]?token|refresh[_-]?token|app[_-]?secret|cookie|authorization|password)\b\s*[:=]\s*["\']?)[^\s,;"\'}]+',r'\1[REDACTED]',message)
        message=re.sub(r'\beyJ[\w-]+\.[\w-]+\.[\w-]+\b','[REDACTED]',message)
        message=re.sub(r'https?://[^\s"<>]+',lambda match:match.group(0).split('?')[0]+'?[QUERY OMITTED]' if '?' in match.group(0) else match.group(0),message)
        self.safe_error['message']=message
        super().__init__('飞书读取失败：'+json.dumps(self.safe_error,ensure_ascii=False))
MAX_WHOLE_WORKBOOK_CELLS = 1_000_000

def _is_rate_limit(safe):
    code = str(safe.get('code') or '')
    subtype = str(safe.get('subtype') or '')
    msg = str(safe.get('message') or '')
    return code in ('429', '99991400') or subtype == 'rate_limit' or bool(re.search(r'rate[_ -]?limit|too many requests|限流|频率', msg, re.I))

def run(args, retry_waits=(2, 5, 12)):
    argv=[LARK_BIN,'--as','user',*args]
    for wait in (*retry_waits, None):
        record={'argv':argv,'kind':'read'};COMMANDS.append(record)
        p=subprocess.run(argv,capture_output=True,text=True,env=ENV,timeout=120);record['exit']=p.returncode
        raw=p.stdout if p.returncode==0 else p.stderr
        try: result=json.loads(raw[raw.index('{'):])
        except Exception:
            if p.returncode!=0 and p.stdout and '{' in p.stdout:
                try: result=json.loads(p.stdout[p.stdout.index('{'):])
                except Exception: raise RuntimeError('飞书读取未返回有效数据')
            else:
                raise RuntimeError('飞书读取未返回有效数据')
        if not isinstance(result,dict):raise RuntimeError('飞书读取未返回有效数据对象')
        native=tuple(args[:3]) in (('drive','file.comments','list'),('drive','file.comment.replys','list'))
        if 'ok' not in result and native:
            if not p.returncode and type(result.get('code')) is int and result['code']==0 and isinstance(result.get('data'),dict):
                return {'ok':True,'identity':'user','data':result['data'],'original':result}
            error={'type':'api_error','code':result.get('code'),'message':result.get('msg','原生评论接口结果无效')}
            for key in ('request_id','log_id','missing_scopes'):
                if key in result:error[key]=result[key]
            failure=ReadError(error,p.returncode);record['safeError']=failure.safe_error
            if wait is not None and _is_rate_limit(failure.safe_error):
                time.sleep(wait);continue
            raise failure
        if p.returncode or result.get('ok') is not True:
            failure=ReadError(result.get('error',{}),p.returncode);record['safeError']=failure.safe_error
            if wait is not None and _is_rate_limit(failure.safe_error):
                time.sleep(wait);continue
            raise failure
        if result.get('identity') not in (None,'user'):raise RuntimeError('飞书返回身份与绑定用户身份不一致')
        if not isinstance(result.get('data'),dict):raise RuntimeError('飞书命令未返回有效数据对象')
        return result
def col(n):
    v=''
    while n:n,r=divmod(n-1,26);v=chr(65+r)+v
    return v
def read_sheet(workbook,sheet,info):
    rows=info['row_count'];cols=info['column_count'];blocks=[];pages=[]
    def read_window(r1,r2,c1,c2):
        range_=f'{col(c1)}{r1}:{col(c2)}{r2}'
        response=run(['sheets','+csv-get','--spreadsheet-token',workbook,'--sheet-id',sheet,'--range',range_,'--max-chars','500000'])
        data=response['data']
        if data.get('has_more') or data.get('truncated'):
            if r1<r2:
                mid=(r1+r2)//2;read_window(r1,mid,c1,c2);read_window(mid+1,r2,c1,c2);return
            if c1<c2:
                mid=(c1+c2)//2;read_window(r1,r2,c1,mid);read_window(r1,r2,mid+1,c2);return
            raise RuntimeError(f'单元格 {range_} 内容超出读取容量')
        meta={'token':workbook,'sheet':sheet,'name':info.get('sheet_name',sheet),'range':range_,'row_count':rows,'column_count':cols,'columnStart':c1,'columnEnd':c2,'ok':True,'bounded':False,'has_more':False,'captured_at':datetime.datetime.now(datetime.timezone.utc).isoformat()}
        blocks.extend(sheet_blocks(response,meta));pages.append({'manifest':meta,'response':response})
    for r1 in range(1,rows+1,200):
        for c1 in range(1,cols+1,100):read_window(r1,min(rows,r1+199),c1,min(cols,c1+99))
    return blocks,pages
def expand_synced(source,xml,originals,warnings,stack=(),depth=0,budget=None,resource_root=None):
    """Read only the embedded block, never the whole linked document or a directory."""
    budget=budget if budget is not None else [40]
    root=ET.fromstring('<root>'+xml+'</root>')
    for component in list(root.iter('synced_reference')):
        token=component.get('src-token');block=component.get('src-block-id');key=(token,block)
        if not token or not block or key in stack or depth>=4 or budget[0]<=0:
            warnings.append('同步引用未展开：标识缺失、循环引用或超出明确读取深度');continue
        try:
            budget[0]-=1
            response=run(['docs','+fetch','--doc',token,'--detail','with-ids','--scope','range','--start-block-id',block,'--end-block-id',block])['data']['document']
            fragment=response['content']
            html_resources=archive_html(response,resource_root)
            originals.setdefault('htmlResources',[]).extend(html_resources.values())
            originals.setdefault('syncedReferences',[]).append({'containerBlockId':component.get('id'),'sourceToken':token,'sourceBlockId':block,'document':response})
            expanded=expand_synced(source,fragment,originals,warnings,stack+(key,),depth+1,budget,resource_root=resource_root)
            embedded=ET.fromstring('<root>'+expanded+'</root>')
            prefix='sync-'+component.get('id',hashlib.sha256(str(key).encode()).hexdigest()[:16])+'-'
            for item in embedded.iter():
                if item.tag=='html5-block' and not item.get('captured-asset'):
                    captured=html_resources.get(item.get('data-ref'),{})
                    if captured.get('asset'):item.set('captured-asset',captured['asset'])
                if item.get('id'):
                    item.set('original-block-id',item.get('id'));item.set('id',prefix+item.get('id'))
                    item.set('source-token',token);item.set('container-block-id',component.get('id',''))
            for item in list(embedded):component.append(item)
            component.set('resolved','true')
        except Exception as error:warnings.append('同步引用读取失败：'+str(error)[:250])
    return ''.join(ET.tostring(item,encoding='unicode') for item in root)
def slide_content(presentation, token):
    if presentation.get('presentation_id') != token or presentation.get('revision_id') is None:
        raise RuntimeError('未取得指定幻灯片的原始版本')
    root = ET.fromstring(presentation['content'])
    slides = root.findall('{*}slide')
    if not slides:
        raise RuntimeError('飞书返回的幻灯片缺少页面')
    blocks, components = [], []

    def paragraphs(element):
        return '\n'.join(filter(None, (''.join(p.itertext()).strip() for p in element.iterfind('.//{*}p'))))

    def visit(element, prefix, heading):
        kind = element.tag.split('}')[-1]
        if kind in ('group', 'data'):
            for index, child in enumerate(element, 1):
                visit(child, prefix + '-' + str(index), heading)
            return
        block_id = page_key + '-' + element.get('id', prefix)
        base = {'id': block_id, 'heading': heading, 'slideId': slide_id}
        if kind in ('shape', 'note', 'line', 'polyline'):
            text = paragraphs(element)
            if text:
                blocks.append({**base, 'type': 'paragraph', 'text': text})
        elif kind == 'img':
            components.append({**base, 'type': 'img', 'token': element.get('src', '')})
            blocks.append({**base, 'type': 'image', 'text': '[图片]'})
        elif kind == 'table':
            for index, row in enumerate(element.findall('{*}tr'), 1):
                cells = [paragraphs(cell) for cell in row.findall('{*}td')]
                blocks.append({**base, 'id': f'{block_id}-r{index}', 'type': 'table-row',
                               'row': index, 'text': ' | '.join(cells)})
        elif kind != 'icon':
            components.append({**base, 'type': 'slide_' + kind})

    for number, slide in enumerate(slides, 1):
        slide_id = slide.get('id', str(number))
        page_key = 'slide-' + slide_id
        heading = f'第 {number} 页'
        blocks.append({'id': page_key, 'type': 'heading', 'heading': heading, 'text': heading})
        for br in slide.iterfind('.//{*}br'):
            br.text = '\n'
        for part in ('data', 'note'):
            element = slide.find('{*}' + part)
            if element is not None:
                visit(element, part, heading if part == 'data' else heading + ' / 演讲备注')
    if len({b['id'] for b in blocks}) != len(blocks):
        raise RuntimeError('幻灯片中的内容定位重复，请重新核对原件')
    return root.findtext('{*}title'), {'blocks': blocks, 'components': components, 'people': [],
                                       'layout': {'blockOrder': [b['id'] for b in blocks]}}

def capture(source, *, defer_attachments=False):
    roster_sheets=set(source.pop('rosterSheets',[]) or [])
    if source.get('rosterSheet'):roster_sheets.add(source['rosterSheet'])
    data_root=source.pop('dataRoot',None)
    capture_parts=source.pop('captureParts',None)
    reuse_media=source.pop('reuseMedia',[]);reuse_attachments=source.pop('reuseAttachments',[])
    url=urllib.parse.urlparse(source['url'])
    path=re.fullmatch(r'/(docx|wiki|sheets|slides|base|bitable)/([A-Za-z0-9_-]{1,128})/?',url.path)
    from lark_identity import is_lark_host
    if url.scheme!='https' or url.username or url.password or url.port or not is_lark_host(url.hostname) or not path:
        raise RuntimeError('请填写飞书文档、知识库或表格链接')
    kind,token=path.groups()
    if kind=='wiki':
        node=run(['wiki','+node-get','--node-token',source['url']])['data'];kind=node['obj_type'];token=node['obj_token']
    kind={'base':'bitable','sheets':'sheet'}.get(kind,kind)
    expected=source.pop('expectedNative',None)
    scope=source.get('registrationScope') or (expected or {}).get('scope') or {}

    if scope.get('kind')=='unresolved':raise RuntimeError('范围待核实')
    if expected and (expected.get('nativeKind')!=kind or expected.get('nativeToken')!=token or expected.get('scope')!=scope):
        raise RuntimeError('知识库指向已变更，待人工确认')
    source.update(nativeKind=kind,nativeToken=token)
    if kind=='bitable':
        if scope.get('kind')=='view':
            source['bitable']={'baseToken':token,'tableId':scope['table'],'viewId':scope['view']}
        if not source.get('bitable'):raise RuntimeError('多维表格的登记视图待核实')
        from capture_bitable import capture_view
        return capture_view(source,lambda args:run([*args,'--format','json'])['data'])
    if scope.get('kind')=='view' or (scope.get('kind')=='sheet' and kind!='sheet'):raise RuntimeError('登记范围与实际原文类型不一致')
    originals={'tables':[]};tables=[];warnings=[]
    if kind in ('sheet','sheets'):
        book=run(['sheets','+workbook-info','--spreadsheet-token',token])['data'];revision=book.get('revision');title=book.get('title',source.get('title',token))
        registered_sheet=scope.get('sheet') or source.get('rosterSheet') or (urllib.parse.parse_qs(url.query).get('sheet') or [None])[0]
        all_sheets=book.get('sheets') or []
        if not registered_sheet and len(all_sheets) > 1:
            total_cells=sum(int(s.get('row_count') or 0) * int(s.get('column_count') or 0) for s in all_sheets)
            if total_cells > MAX_WHOLE_WORKBOOK_CELLS:
                visible=[s for s in all_sheets if not s.get('is_hidden')]
                preview='、'.join(f"{s.get('sheet_name') or s.get('sheet_id')}(?sheet={s.get('sheet_id')})" for s in (visible or all_sheets)[:5])
                raise RuntimeError(f"整本表格规模过大（共 {len(all_sheets)} 个工作表、约 {round(total_cells/10000)} 万单元格），超出单次整本采集上限；请改用带 ?sheet=工作表ID 的链接单独登记需要的页签（如：{preview}）")
        wanted=[(token,s['sheet_id']) for s in all_sheets if not registered_sheet or s['sheet_id']==registered_sheet]
        if registered_sheet and not wanted:raise RuntimeError('登记的工作表不可读或已变更')
        normalized={'blocks':[],'components':[],'people':[]};books={token:book}
    elif kind=='slides':
        params = {'xml_presentation_id': token, 'revision_id': -1}
        presentation = run(['slides', 'xml_presentations', 'get', '--params', json.dumps(params)])['data']['xml_presentation']
        title, normalized = slide_content(presentation, token)
        title = title or source.get('title') or token
        revision = presentation['revision_id']
        originals['slidePresentation'] = presentation
        books, wanted = {}, []
    elif kind=='docx':
        response=run(['docs','+fetch','--doc',source['url'],'--detail','with-ids'])['data']['document'];xml=response['content'];originals['xml']=xml
        source['nativeDocumentId']=response.get('document_id')
        if source['nativeDocumentId'] and source['nativeDocumentId']!=token:raise RuntimeError('文档接口返回的原文编号不一致')
        html_resources=archive_html(response,data_root);originals['htmlResources']=list(html_resources.values())
        revision=response.get('revision_id',response.get('revision'));root=ET.fromstring('<root>'+xml+'</root>');title=next((''.join(e.itertext()) for e in root if e.tag=='title'),source.get('title',token))
        if source['nativeDocumentId']:
            from native_docx import current_graph,normalize_graph
            from collect_archive import cli_result
            from pathlib import Path
            graph=current_graph(source['nativeDocumentId'],lambda args:cli_result(args,Path.cwd())['data'])
            if revision is not None and str(revision)!=str(graph['revision']):raise RuntimeError('两次读取间文档已更新，请重试以取得同一版本')
            revision=graph['revision'];title=graph['document'].get('title') or title
            originals['nativeGraph']=graph
            normalized=normalize_graph(source,graph,xml,html_resources)
            tables.extend(normalized.pop('nativeTables',[]))
        else:
            expanded=expand_synced(source,xml,originals,warnings,resource_root=data_root)
            expanded_root=ET.fromstring('<root>'+expanded+'</root>')
            for item in expanded_root.iter('html5-block'):
                if not item.get('captured-asset') and html_resources.get(item.get('data-ref'),{}).get('asset'):item.set('captured-asset',html_resources[item.get('data-ref')]['asset'])
            expanded=''.join(ET.tostring(item,encoding='unicode') for item in expanded_root)
            normalized=normalize(source,expanded)
            normalized['layout']={'blockOrder':[item.get('id') for item in expanded_root.iter() if item.get('id')]}
        books={};wanted=[];sheet_hosts={}
        html_coverage=attach_html(normalized,originals.get('htmlResources',[]))
        for component in normalized['components']:
            if component['type']=='sheet':
                raw=component.get('token','');sheet=component.get('sheet-id');parts=raw.split('_');
                pair=None
                if sheet:pair=(raw,sheet)
                elif len(parts)==2:pair=tuple(parts)
                else:warnings.append('表格标识未解析')
                if pair:
                    wanted.append(pair)
                    sheet_hosts.setdefault(pair,[]).append(component)
    else:
        raise RuntimeError('暂不支持这种飞书资料类型')
    if kind!='docx':sheet_hosts={}
    for workbook,sheet in dict.fromkeys(wanted):
        try:
            if workbook not in books:books[workbook]=run(['sheets','+workbook-info','--spreadsheet-token',workbook])['data']
            info=next(s for s in books[workbook]['sheets'] if s['sheet_id']==sheet);rows=info['row_count'];cols=info['column_count']
            blocks,pages=read_sheet(workbook,sheet,info)
            structure=None
            try:
                structure=run(['sheets','+sheet-info','--spreadsheet-token',workbook,'--sheet-id',sheet,'--include','merges'])['data']
            except Exception:
                structure=None
            selected_sheet=urllib.parse.parse_qs(url.query).get('sheet',[])
            if sheet in selected_sheet or sheet in roster_sheets:
                try:
                    if structure is None:raise ValueError('未取得合并格信息')
                    from parse_sources import attach_roster_cells
                    captured={}
                    for page in pages:
                        meta=page['manifest']
                        if str(page['response']['data'].get('revision'))!=str(books[workbook]['revision']):raise ValueError('显示值版本有变化')
                        def read_mentions(r1,r2,c1,c2):
                            area=f'{col(c1)}{r1}:{col(c2)}{r2}'
                            rich=run(['sheets','+cells-get','--spreadsheet-token',workbook,'--sheet-id',sheet,'--range',area,'--include','value','--max-chars','500000'])['data']
                            if rich.get('has_more') or any(v.get('truncated') for v in rich.get('ranges',[])):
                                if r1<r2:
                                    mid=(r1+r2)//2;read_mentions(r1,mid,c1,c2);read_mentions(mid+1,r2,c1,c2);return
                                if c1<c2:
                                    mid=(c1+c2)//2;read_mentions(r1,r2,c1,mid);read_mentions(r1,r2,mid+1,c2);return
                                raise ValueError('原格富文本未读完整')
                            for person in attach_roster_cells(blocks,rich,structure,books[workbook]['revision']):
                                captured.setdefault(person['openId'],set()).update(person['aliases'])
                        start,end=(int(re.search(r'\d+',pos).group()) for pos in meta['range'].split(':'))
                        read_mentions(start,end,meta['columnStart'],meta['columnEnd'])
                    normalized['people'].extend({'openId':uid,'aliases':sorted(names)} for uid,names in captured.items())
                except Exception:
                    for block in blocks:
                        block.pop('cellPeople',None);block.pop('cellDisplayNames',None);block.pop('mergedCells',None)
                    warnings.append('本次未核齐名册账号或合并范围，人员分工需核对原格')
            if isinstance(structure,dict):
                merges=structure.get('merged_cells') or structure.get('merges') or []
                if merges:
                    expand_sheet_merges(blocks,merges,update_cells=(sheet not in roster_sheets))
            hosts=sheet_hosts.get((workbook,sheet),[])
            if hosts:
                for host_idx,host_comp in enumerate(hosts):
                    comp_blocks=[copy.deepcopy(b) for b in blocks]
                    host_heading=host_comp.get('heading','')
                    for b in comp_blocks:
                        if host_idx>0:b['id']=f"{host_comp['id']}-{b['id']}"
                        b['hostBlockId']=host_comp['id']
                        if host_heading:
                            b['sectionHeading']=host_heading
                            b['heading']=f"{host_heading} / {b['heading']}" if b.get('heading') else host_heading
                    host_comp['fragmentBlockOrder']=[b['id'] for b in comp_blocks]
                    order_list=normalized.get('layout',{}).get('blockOrder')
                    if isinstance(order_list,list) and host_comp['id'] in order_list:
                        at=order_list.index(host_comp['id'])+1
                        order_list[at:at]=host_comp['fragmentBlockOrder']
                    normalized['blocks'].extend(comp_blocks)
            else:
                normalized['blocks'].extend(blocks)
            originals['tables'].extend(pages)
            tables.append({'token':workbook,'sheet':sheet,'name':info.get('sheet_name',sheet),'range':f'A1:{col(cols)}{rows}','row_count':rows,'column_count':cols,'ok':True,'bounded':False,'has_more':False,'pages':len(pages)})
        except Exception as e:
            tables.append({'token':workbook,'sheet':sheet,'ok':False,'error':str(e)[:300]})
            for host_comp in sheet_hosts.get((workbook,sheet),[]):
                pid='placeholder-'+host_comp['id']
                if not any(b.get('id')==pid for b in normalized['blocks']):
                    normalized['blocks'].append({'id':pid,'type':'component-placeholder','componentType':'sheet','originBlock':host_comp['id'],'heading':host_comp.get('heading',''),'text':'[未解析内嵌电子表格]'})
                    host_comp['fragmentBlockOrder']=[pid]
                    order_list=normalized.get('layout',{}).get('blockOrder')
                    if isinstance(order_list,list) and host_comp['id'] in order_list:
                        at=order_list.index(host_comp['id'])+1
                        order_list[at:at]=[pid]
    source.update(title=title,revision=revision,capturedAt=datetime.datetime.now(datetime.timezone.utc).isoformat(),status='read')
    missing={}
    for c in normalized['components']:
        if c['type']!='sheet' and not (c['type']=='synced_reference' and c.get('resolved')=='true') and not (c['type']=='html5-block' and c.get('captured-asset')):missing[c['type']]=missing.get(c['type'],0)+1
    source['coverage']={'blocks':len(normalized['blocks']),'tables':sum(t.get('ok',False) for t in tables),'unread':missing,'comments':'未读取','incompleteTables':sum(not t.get('ok') or t.get('bounded') or t.get('has_more') for t in tables),'warnings':warnings}
    if kind=='docx':
        source['coverage']['embeddedHtml']=html_coverage
        if html_coverage['pending']:source['coverage']['unread']['dynamic_html']=html_coverage['pending']
    normalized.update(source=source,tables=tables,original=originals,media=reuse_media,attachments=reuse_attachments)
    if data_root:
        from supplement_source import enrich
        return enrich(source,normalized,data_root,parts=capture_parts,defer_attachments=defer_attachments)
    return {'source':source,'normalized':normalized}
if __name__=='__main__':
    try: print(json.dumps({'ok':True,**capture(json.loads(sys.stdin.read()))},ensure_ascii=False))
    except Exception as e:print(json.dumps({'ok':False,'error':str(e)[:400]},ensure_ascii=False));sys.exit(1)
