"""Capture the current, root-reachable document graph, without following links.

The convenience XML endpoint can return stale synced-reference representations.
Native blocks determine membership and order; the XML is retained as an original
and only supplements unsupported blocks with the exact same native block ID.
"""
import datetime,json,re,urllib.parse,hashlib,xml.etree.ElementTree as ET

TEXT_KEYS={1:'page',2:'text',**{n:'heading'+str(n-2) for n in range(3,12)},12:'bullet',13:'ordered',14:'code',15:'quote',17:'todo'}
CONTAINERS={24,25,32,33,34,36,37,38,39,44,45,47,49}
COMPONENT_LABELS={
    'sheet':'内嵌电子表格',
    'file':'文档附件',
    'synced_reference':'同步引用块',
    'iframe':'内嵌网页',
    'isv':'文档插件组件',
    'calendar_event':'日程卡片',
    'diagram':'流程图或绘图',
    'meego':'项目卡片',
    'bitable':'内嵌多维表格',
    'mindnote':'思维笔记',
    'native-18':'内嵌多维表格',
    'native-26':'内嵌网页',
    'native-29':'思维笔记',
    'native-40':'文档插件组件',
}

def file_metadata(value, source):
    metadata = {}
    if source is not None and source.tag == 'source' and source.get('token') == value.get('token'):
        metadata['mime'] = source.get('mime')
        size = source.get('size')
    else:
        size = None
    for candidate in (value.get('size'), size):
        if type(candidate) is int and candidate >= 0 or isinstance(candidate, str) and re.fullmatch(r'[0-9]{1,20}', candidate):
            metadata['declaredSize'] = int(candidate)
            break
    return metadata

def current_graph(document_id,call,root_id=None):
    if root_id:return subtree_graph(document_id,root_id,call)
    path='/open-apis/docx/v1/documents/'+document_id
    before=call(['api','GET',path])['document']
    if before.get('document_id')!=document_id:raise RuntimeError('原生文档身份不一致')
    pages=[];blocks={};seen=set();params={'page_size':500,'document_revision_id':-1,'user_id_type':'open_id'}
    endpoint=path+'/blocks'
    if root_id:endpoint+='/'+root_id+'/children';params['with_descendants']=True
    while True:
        page=call(['api','GET',endpoint,'--params',json.dumps(params)])
        if not isinstance(page.get('items'),list) or type(page.get('has_more')) is not bool:raise RuntimeError('文档块分页完成证据缺失')
        pages.append({'params':dict(params),'response':page})
        for block in page['items']:
            key=block.get('block_id')
            if not isinstance(key,str) or not key:raise RuntimeError('原生文档块缺少标识')
            if key in blocks and blocks[key]!=block:raise RuntimeError('分页中同一文档块内容发生变化')
            blocks[key]=block
        if not page['has_more']:break
        token=page.get('page_token')
        if not token or token in seen or len(pages)>=200:raise RuntimeError('文档块分页中断或超过读取容量')
        seen.add(token);params['page_token']=token
    after=call(['api','GET',path])['document']
    if before.get('revision_id') is None or before.get('revision_id')!=after.get('revision_id'):raise RuntimeError('读取期间文档已更新，未将混合版本归档，请重试')
    root_id=root_id or document_id
    if root_id not in blocks:
        blocks[root_id]=call(['api','GET',path+'/blocks/'+root_id])['block']
        final=call(['api','GET',path])['document']
        if final.get('revision_id')!=after.get('revision_id'):raise RuntimeError('读取根节点期间文档已更新，请重试')
    order=[];visiting=set();visited=set()
    def walk(key):
        if key in visiting:raise RuntimeError('文档块树出现循环')
        if key in visited:return
        if key not in blocks:raise RuntimeError('当前文档块树存在未返回的子块：'+key)
        visiting.add(key);visited.add(key);order.append(key)
        for child in blocks[key].get('children',[]):walk(child)
        visiting.remove(key)
    walk(root_id)
    return {'document':after,'documentId':document_id,'blocks':[blocks[key] for key in order],'pages':pages,'rootId':root_id,
            'revision':after['revision_id'],'reachableCount':len(order),'unreachableCount':len(blocks)-len(order),'complete':True}

def subtree_graph(document_id,root_id,call):
    """Block-level sharing can allow a subtree while denying document metadata.

    Verify two complete, identical subtree reads instead of requiring wider access.
    The content fingerprint is explicitly not a platform document revision number.
    """
    def read():
        params={'page_size':500,'document_revision_id':-1,'user_id_type':'open_id','with_descendants':True};pages=[];blocks={};seen=set()
        while True:
            result=call(['api','GET','/open-apis/docx/v1/documents/'+document_id+'/blocks/'+root_id+'/children','--params',json.dumps(params)])
            if not isinstance(result.get('items'),list) or type(result.get('has_more')) is not bool:raise RuntimeError('引用块子孙分页证据缺失')
            pages.append({'params':dict(params),'response':result})
            for block in result['items']:
                key=block.get('block_id')
                if not isinstance(key,str) or key in blocks and blocks[key]!=block:raise RuntimeError('引用块分页结果不一致')
                blocks[key]=block
            if len(blocks)>20000:raise RuntimeError('引用块超过单次读取容量')
            if not result['has_more']:break
            token=result.get('page_token')
            if not token or token in seen:raise RuntimeError('引用块分页未前进')
            seen.add(token);params['page_token']=token
        order=[];visiting=set();visited=set()
        def walk(key):
            if key in visiting or key not in blocks:raise RuntimeError('引用块树存在循环或未返回的子块')
            if key in visited:return
            visiting.add(key);visited.add(key);order.append(key)
            for child in blocks[key].get('children',[]):walk(child)
            visiting.remove(key)
        walk(root_id)
        return {'blocks':[blocks[key] for key in order],'pages':pages,'unreachableCount':len(blocks)-len(order)}
    first=read();second=read();encoded=lambda value:json.dumps(value,sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()
    if encoded(first['blocks'])!=encoded(second['blocks']):raise RuntimeError('引用块读取期间内容发生变化，请重试')
    fingerprint=hashlib.sha256(encoded(second['blocks'])).hexdigest()
    return {**second,'firstReadPages':first['pages'],'rootId':root_id,'documentId':document_id,'document':{'document_id':document_id},'revision':'content-sha256:'+fingerprint,
        'revisionBasis':'two_identical_complete_subtree_reads','reachableCount':len(second['blocks']),'complete':True,'capturedAt':datetime.datetime.now(datetime.timezone.utc).isoformat()}

def normalize_graph(source,graph,xml='',html_resources=None):
    nodes={block['block_id']:block for block in graph['blocks']};root=graph['rootId']
    sdk={};names={}
    if xml:
        tree=ET.fromstring('<root>'+xml+'</root>')
        sdk={node.get('id'):node for node in tree.iter() if node.get('id')}
        names={node.get('user-id'):node.get('user-name') for node in tree.iter('cite') if node.get('user-id') and node.get('user-name')}
    blocks=[];components=[];people={};headings=[];levels=[];native_tables=[];order=[]
    def inline(value):
        result=[]
        for element in value.get('elements',[]):
            if 'text_run' in element:result.append(element['text_run'].get('content',''))
            elif 'mention_user' in element:
                mention=element['mention_user'];uid=mention.get('user_id');label=mention.get('name') or names.get(uid)
                if uid and label:people.setdefault(uid,set()).add(label)
                result.append('@'+(label or '人员引用（未提供姓名）'))
            elif 'mention_doc' in element:
                mention=element['mention_doc'];result.append(mention.get('title') or mention.get('url') or '[文档引用]')
            elif 'equation' in element:result.append(element['equation'].get('content',''))
            elif 'reminder' in element:
                value=element['reminder'].get('expire_time')
                try:result.append(datetime.datetime.fromtimestamp(float(value)/1000 if float(value)>1e11 else float(value),datetime.timezone(datetime.timedelta(hours=8))).isoformat())
                except (ValueError,TypeError):result.append('[日期提醒]')
            elif 'file' in element:result.append(element['file'].get('name','[文件]'))
            else:result.append('[富文本元素：'+','.join(element.keys())+']')
        return ''.join(result)
    def block_text(node):
        kind=node['block_type']
        if kind not in TEXT_KEYS:return ''
        payload=node.get(TEXT_KEYS[kind],{})
        value=inline(payload).strip()
        if kind==17 and value:
            done=bool((payload.get('style') or {}).get('done'))
            value=('[已完成] ' if done else '[未完成] ')+value
        return value
    def descendants(key):
        node=nodes[key];kind=node['block_type'];texts=[]
        if kind in TEXT_KEYS:
            text=block_text(node)
            if text:texts.append(text)
        elif kind==19:
            direct=inline(node.get('callout',{})).strip()
            inner=[]
            for child in node.get('children',[]):inner.extend(descendants(child))
            combined='\n'.join(part for part in ([direct] if direct else [])+inner if part)
            if combined:texts.append('[提示框] '+combined)
            return texts
        for child in node.get('children',[]):texts.extend(descendants(child))
        return texts
    def add_placeholder(comp_id,comp_type,text,heading,extra):
        pid='placeholder-'+comp_id
        order.append(pid)
        blocks.append({'id':pid,'type':'component-placeholder','componentType':comp_type,'originBlock':comp_id,'heading':heading,'text':text,**extra})
    def walk(key,cell=None,list_depth=0,callout_id=None):
        nonlocal levels,headings
        node=nodes[key];kind=node['block_type'];heading=' / '.join(headings);extra={'nativeDocumentId':graph.get('documentId',root),'sourceBlockId':key}
        order.append(key)
        host_pos=len(order)-1
        if cell:extra.update(table=cell['table'],cellId=cell['id'],tableRow=cell['row'],tableColumn=cell['column'],inTableCell=True)
        if kind in TEXT_KEYS:
            value=block_text(node)
            if 3<=kind<=11:
                depth=kind-2;levels=[h for h in levels if h[0]<depth]+[(depth,value)];headings=[h[1] for h in levels];heading=' / '.join(headings)
            if kind in (12,13,17):
                style=(node.get(TEXT_KEYS[kind]) or {}).get('style') or {}
                explicit_indent=style.get('indent_level') if isinstance(style.get('indent_level'),int) else style.get('indent') if isinstance(style.get('indent'),int) else None
                extra['indentLevel']=explicit_indent if explicit_indent is not None else list_depth
            elif list_depth>0:
                extra['indentLevel']=list_depth
            block_type='title' if kind==1 else 'h'+str(kind-2) if 3<=kind<=11 else 'pre' if kind==14 else 'p'
            if callout_id and kind!=1 and not (3<=kind<=11):
                extra['calloutId']=callout_id
                if block_type=='p':block_type='callout'
                if value and not value.startswith('[提示框]'):value='[提示框] '+value
            if value:blocks.append({'id':key,'type':block_type,'heading':heading,'text':value,**extra})
        elif kind==19:
            direct=inline(node.get('callout',{})).strip()
            if direct:
                c_extra=dict(extra)
                if list_depth>0:c_extra['indentLevel']=list_depth
                blocks.append({'id':key,'type':'callout','heading':heading,'text':'[提示框] '+direct,**c_extra})
            for child in node.get('children',[]):walk(child,cell,list_depth,callout_id or key)
            return
        elif kind==31:
            table=node.get('table',{});prop=table.get('property',{});rows=prop.get('row_size');cols=prop.get('column_size');cells=table.get('cells') or node.get('children',[])
            if not isinstance(rows,int) or not isinstance(cols,int) or rows*cols!=len(cells):raise RuntimeError('原生表格行列与单元格数量不一致')
            merges=prop.get('merge_info',[]);native_tables.append({'id':key,'row_count':rows,'column_count':cols,'ok':True,'bounded':False,'has_more':False,'native':True})
            grid_texts=[['\n'.join(descendants(cells[r*cols+c])) for c in range(cols)] for r in range(rows)]
            covered=set()
            for r in range(rows):
                for c in range(cols):
                    if (r,c) in covered:continue
                    m_info=merges[r*cols+c] if r*cols+c<len(merges) and isinstance(merges[r*cols+c],dict) else {}
                    r_span=m_info.get('row_span') if isinstance(m_info.get('row_span'),int) and m_info.get('row_span')>=1 else 1
                    c_span=m_info.get('col_span') if isinstance(m_info.get('col_span'),int) and m_info.get('col_span')>=1 else 1
                    if r_span>1 or c_span>1:
                        anchor=grid_texts[r][c]
                        for dr in range(r_span):
                            for dc in range(c_span):
                                if (dr or dc) and r+dr<rows and c+dc<cols:
                                    covered.add((r+dr,c+dc))
                                    if anchor and not grid_texts[r+dr][c+dc].strip():
                                        grid_texts[r+dr][c+dc]=anchor
            for row in range(rows):
                order.append(key+'-row-'+str(row+1))
                row_cells=cells[row*cols:(row+1)*cols];texts=grid_texts[row]
                details=[{'id':child,'rowSpan':(merges[row*cols+i] if row*cols+i<len(merges) and isinstance(merges[row*cols+i],dict) else {}).get('row_span',1),'colSpan':(merges[row*cols+i] if row*cols+i<len(merges) and isinstance(merges[row*cols+i],dict) else {}).get('col_span',1)} for i,child in enumerate(row_cells)]
                blocks.append({'id':key+'-row-'+str(row+1),'type':'row','heading':heading,'text':' | '.join(texts),'table':key,'row':row+1,'cells':texts,'cellDetails':details,'nativeDocumentId':root})
                for column,child in enumerate(row_cells):walk(child,{'id':child,'table':key,'row':row+1,'column':column+1})
            return
        elif kind in (27,43):
            value=node.get('image' if kind==27 else 'board',{})
            components.append({'id':key,'type':'image' if kind==27 else 'whiteboard','token':value.get('token'),'heading':heading,'hostOrderIndex':host_pos,**extra})
        elif kind==30:
            components.append({'id':key,'type':'sheet',**node.get('sheet',{}),'heading':heading,'hostOrderIndex':host_pos,**extra})
        elif kind==23:
            value=node.get('file',{});fallback=sdk.get(key)
            components.append({'id':key,'type':'file','token':value.get('token'),'name':value.get('name'),'heading':heading,'hostOrderIndex':host_pos,**file_metadata(value,fallback),**extra})
            fname=value.get('name') or value.get('token') or '未命名附件'
            add_placeholder(key,'file',f'[附件: {fname}]',heading,extra)
        elif kind==50:
            reference=node.get('reference_synced',{})
            components.append({'id':key,'type':'synced_reference','heading':heading,'hostOrderIndex':host_pos,'nativeBlock':node,'src-token':reference.get('source_document_id'),'src-block-id':reference.get('source_block_id'),**extra})
            add_placeholder(key,'synced_reference','[未展开同步引用块]',heading,extra)
        elif kind==40 and node.get('add_ons',{}).get('record'):
            record=node['add_ons']['record']
            try:record=json.loads(record)
            except (ValueError,TypeError):pass
            blocks.append({'id':key,'type':'platform-component','heading':heading,'text':'插件组件原始配置\n'+json.dumps(record,ensure_ascii=False),'componentData':record,**extra})
        elif kind not in CONTAINERS and kind!=22:
            fallback=sdk.get(key)
            if fallback is not None and fallback.tag=='html5-block':
                resource=(html_resources or {}).get(fallback.get('data-ref'),{})
                components.append({'id':key,'type':'html5-block','heading':heading,'hostOrderIndex':host_pos,'captured-asset':resource.get('asset'),**extra})
                if not resource.get('asset'):
                    add_placeholder(key,'html5-block','[未解析内嵌组件: html5-block]',heading,extra)
            elif kind in (20,48):
                # A preview points to another resource; it is not authorization to collect it.
                value=node.get('chat_card') or node.get('link_preview') or {};blocks.append({'id':key,'type':'resource-reference','heading':heading,'text':'原文链接卡片\n'+json.dumps(value,ensure_ascii=False),'reference':value,**extra})
            else:
                tag=fallback.tag if fallback is not None else 'native-'+str(kind)
                components.append({'id':key,'type':tag,'heading':heading,'hostOrderIndex':host_pos,'nativeRecordSaved':True,'nativeBlock':node,**(fallback.attrib if fallback is not None else {}),**extra})
                label=COMPONENT_LABELS.get(tag,tag)
                add_placeholder(key,tag,f'[未解析内嵌组件: {label}]',heading,extra)
        next_depth=list_depth+1 if kind in (12,13,17) else list_depth
        for child in node.get('children',[]):walk(child,cell,next_depth,callout_id)
    walk(root)
    return {'blocks':blocks,'components':components,'people':[{'openId':uid,'aliases':sorted(aliases)} for uid,aliases in people.items()],
            'layout':{'blockOrder':order},'nativeTables':native_tables,'documentRepresentation':'native-current-v1'}

def refresh_layout(normalized):
    """Reparse placement from saved original blocks; no external read or re-download."""
    graph=normalized.get('original',{}).get('nativeGraph')
    if not graph:return
    original=normalized['original'];resources={item.get('referenceId'):item for item in original.get('htmlResources',[]) if item.get('referenceId')}
    parsed=normalize_graph(normalized['source'],graph,original.get('xml',''),resources)
    non_placeholder_ids={b['id'] for b in normalized['blocks'] if b.get('type')!='component-placeholder'}
    drop_placeholders=set()
    for component in normalized.get('components',[]):
        cid=component['id']
        pid='placeholder-'+cid
        if component.get('type')=='sheet':
            sheet_id=component.get('sheet-id') or (str(component.get('token','')).split('_')[1] if '_' in str(component.get('token','')) else None)
            rows=[b for b in normalized['blocks'] if b.get('hostBlockId')==cid or (not b.get('hostBlockId') and b.get('type')=='sheet-row' and sheet_id and b.get('sheet')==sheet_id)]
            if rows:
                for b in rows:
                    b.setdefault('hostBlockId',cid)
                    if component.get('heading') and not b.get('sectionHeading'):
                        b['sectionHeading']=component['heading']
                        if not str(b.get('heading','')).startswith(component['heading']):
                            b['heading']=f"{component['heading']} / {b['heading']}" if b.get('heading') else component['heading']
                if not component.get('fragmentBlockOrder'):
                    component['fragmentBlockOrder']=[b['id'] for b in rows]
                drop_placeholders.add(pid)
            elif not any(b.get('id')==pid for b in normalized['blocks']):
                normalized['blocks'].append({'id':pid,'type':'component-placeholder','componentType':'sheet','originBlock':cid,'heading':component.get('heading',''),'text':'[未解析内嵌电子表格]'})
                component['fragmentBlockOrder']=[pid]
        elif component.get('type')!='file':
            resolved=(component.get('resolved')=='true' or bool(component.get('nativeAcquired')) or bool(component.get('captured-asset'))
                      or bool(component.get('excluded')) or cid in non_placeholder_ids)
            if resolved:drop_placeholders.add(pid)
        if component.get('fragmentBlockOrder') and cid in parsed['layout']['blockOrder']:
            offset=parsed['layout']['blockOrder'].index(cid)+1
            if offset<len(parsed['layout']['blockOrder']) and parsed['layout']['blockOrder'][offset]==pid:
                offset+=1
            parsed['layout']['blockOrder'][offset:offset]=component['fragmentBlockOrder']
    if drop_placeholders:
        normalized['blocks']=[b for b in normalized['blocks'] if b.get('id') not in drop_placeholders]
    normalized['layout']=parsed['layout'];components={item['id']:item for item in parsed['components']}
    positions={key:i for i,key in enumerate(parsed['layout']['blockOrder'])}
    for block in normalized['blocks']:
        if block['id'] in components:
            component=components[block['id']]
            for key in ('table','cellId','tableRow','tableColumn'):
                if key in component:block[key]=component[key]
    normalized['blocks'].sort(key=lambda block:positions.get(block['id'],positions.get(block.get('hostBlockId'),len(positions))))
