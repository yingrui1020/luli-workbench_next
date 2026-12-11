"""Read only human-authorized synced block subtrees, never linked documents."""
import copy,errno,json,pathlib,re,os,shutil
from native_docx import current_graph,normalize_graph
from capture_source import read_sheet,run

def stage_existing(normalized,directory,asset_root):
    if not asset_root:return set()
    base=pathlib.Path(asset_root).resolve();target=pathlib.Path(directory)/'raw/assets';target.mkdir(parents=True,exist_ok=True);reused=set()
    for item in normalized.get('media',[])+normalized.get('attachments',[]):
        name=item.get('asset')
        if not name:continue
        if not re.fullmatch(r'[a-f0-9]{64}\.[a-z0-9]+',name):raise RuntimeError('旧附件标识无效')
        path=(base/name).resolve()
        if path.parent!=base or not path.is_file():raise RuntimeError('旧附件不在归档目录中')
        dest=target/name
        if not dest.exists():
            try:
                os.link(path,dest)
            except OSError as exc:
                if exc.errno!=errno.EXDEV:raise
                shutil.copyfile(path,dest)
        reused.add(name)
    return reused

def acquire(normalized,policy,call,identity_context=None):
    allowed={(item['documentId'],item['blockId']) for item in policy.get('allowedSyncedBlocks',[])}
    exclusions={item['componentId']:item for item in policy.get('excludedComponents',[])}
    excluded_origins={(item['documentId'],item['blockId']):item for item in policy.get('excludedComponents',[])}
    targets=[item for item in normalized.get('components',[]) if item['type']=='synced_reference' and not item.get('containerBlockId')]
    if not targets:return False
    source=normalized['source'];coverage=source.setdefault('coverage',{});unread=coverage.setdefault('unread',{});original=normalized.setdefault('original',{})
    original.setdefault('nativePeople',copy.deepcopy(normalized.get('people',[])))
    captures={item['containerBlockId']:copy.deepcopy(item) for item in original.get('syncedNativeReferences',[])}
    touched=False;excluded=[]
    def remove_fragment(component_id):
        normalized['blocks']=[block for block in normalized['blocks'] if block.get('embeddedSource',{}).get('containerBlockId')!=component_id]
        normalized['components']=[item for item in normalized['components'] if item.get('containerBlockId')!=component_id]
        normalized['tables']=[table for table in normalized.get('tables',[]) if table.get('containerBlockId')!=component_id]
    for component in targets:
        ref=component.get('nativeBlock',{}).get('reference_synced',{});document=ref.get('source_document_id') or component.get('src-token');root=ref.get('source_block_id') or component.get('src-block-id');key=(document,root)
        exclude=excluded_origins.get(key) or exclusions.get(component['id'])
        if exclude and (exclude['documentId'],exclude['blockId'])==key:
            remove_fragment(component['id']);captures.pop(component['id'],None)
            component.update(excluded=True,exclusionReason=exclude['reason'],fragmentBlockOrder=[])
            excluded.append(exclude);touched=True;continue
        component.pop('excluded',None);component.pop('exclusionReason',None)
        if key not in allowed:continue
        if not all(re.fullmatch('[a-zA-Z0-9_-]+',value or '') for value in key):raise RuntimeError('同步块原始标识无效')
        try:
            graph=current_graph(document,call,root_id=root);parsed=normalize_graph(source,graph,original.get('xml',''))
            if identity_context:
                for person in parsed['people']:person['account']={**identity_context,'openId':person['openId'],'displayName':person['aliases'][0] if person['aliases'] else ''}
            prefix='sync-'+component['id']+'-'
            def mapped(value):return prefix+value if value else value
            for block in parsed['blocks']:
                raw_id=block['id'];block['id']=mapped(raw_id);block['heading']=component.get('heading','')+(' / '+block['heading'] if block.get('heading') else '')
                for field in ('table','cellId'):
                    if block.get(field):block[field]=mapped(block[field])
                block['embeddedSource']={'documentToken':document,'blockId':raw_id,'containerBlockId':component['id'],'rootBlockId':root,'revision':graph['revision']}
            for child in parsed['components']:
                child['id']=mapped(child['id']);child['containerBlockId']=component['id'];child['source-token']=document
                for field in ('table','cellId'):
                    if child.get(field):child[field]=mapped(child[field])
            for table in parsed['nativeTables']:table.update(id=mapped(table['id']),containerBlockId=component['id'])
            # An embedded sheet is data inside this explicitly authorized block.
            for sheet in (c for c in parsed['components'] if c['type']=='sheet'):
                try:
                    token=sheet.get('token','');book_token,sheet_id=token.split('_',1);book=run(['sheets','+workbook-info','--spreadsheet-token',book_token])['data'];info=next(value for value in book['sheets'] if value['sheet_id']==sheet_id)
                    rows,pages=read_sheet(book_token,sheet_id,info)
                    for row in rows:row['id']=mapped(row['id']);row['embeddedSource']={'documentToken':document,'rootBlockId':root,'containerBlockId':component['id'],'blockId':sheet['id']}
                    parsed['blocks'].extend(rows);graph.setdefault('embeddedSheets',[]).extend(pages);parsed['nativeTables'].append({'id':sheet['id'],'containerBlockId':component['id'],'ok':True,'bounded':False,'has_more':False})
                except Exception as error:parsed['nativeTables'].append({'id':sheet['id'],'containerBlockId':component['id'],'ok':False,'error':str(error)[:300]})
            remove_fragment(component['id'])
            normalized['blocks'].extend(parsed['blocks']);normalized['components'].extend(parsed['components']);normalized['tables'].extend(parsed['nativeTables'])
            fragment_order=[mapped(value) for value in parsed['layout']['blockOrder']]
            fragment_order.extend(block['id'] for block in parsed['blocks'] if block['id'] not in fragment_order)
            component.update(resolved='true',nativeAcquired=True,fragmentBlockOrder=fragment_order,fragmentRevision=graph['revision']);component.pop('nativeError',None)
            captures[component['id']]={'containerBlockId':component['id'],'documentId':document,'rootBlockId':root,'graph':graph,'people':parsed['people']};touched=True
        except Exception as error:component.update(resolved='false',nativeError=str(error)[:400])
    original['syncedNativeReferences']=list(captures.values());coverage['exclusions']=excluded
    current_people=copy.deepcopy(original['nativePeople'])
    for capture in captures.values():current_people.extend(capture.get('people',[]))
    people={}
    for person in current_people:
        row=people.setdefault(person['openId'],{'aliases':set()});row['aliases'].update(person['aliases'])
        if person.get('account'):row['account']=person['account']
    normalized['people']=[{'openId':key,'aliases':sorted(value['aliases']),**({'account':value['account']} if value.get('account') else {})} for key,value in people.items()]
    missing=sum(item['type']=='synced_reference' and item.get('resolved')!='true' and not item.get('excluded') for item in normalized['components'])
    if missing:unread['synced_reference']=missing
    else:unread.pop('synced_reference',None)
    for kind in {item['type'] for item in normalized['components']} - {'sheet','image','img','whiteboard','file','synced_reference'}:
        count=sum(item['type']==kind and item.get('resolved')!='true' and not item.get('nativeAcquired') and not item.get('captured-asset') for item in normalized['components'])
        if count:unread[kind]=count
        else:unread.pop(kind,None)
    coverage['tables']=sum(table.get('ok',False) for table in normalized.get('tables',[]));coverage['incompleteTables']=sum(not table.get('ok') or table.get('bounded') or table.get('has_more') for table in normalized.get('tables',[]))
    return touched
