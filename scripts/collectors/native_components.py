"""Read the native records of document-owned components; never follow external pages."""
import json,re,urllib.parse,xml.etree.ElementTree as ET

def acquire(normalized,source,call):
    components=normalized.get('components',[]);targets=[component for component in components if component.get('type') in ('isv','calendar_event','iframe') and not component.get('nativeAcquired') and component.get('resolved')!='true']
    if not targets:
        unread=normalized['source'].setdefault('coverage',{}).setdefault('unread',{})
        for kind in ('isv','calendar_event','iframe'):
            if not any(c['type']==kind and not c.get('nativeAcquired') and c.get('resolved')!='true' for c in components):unread.pop(kind,None)
        return
    if len(targets)>100:raise RuntimeError('未解析组件超过本次 100 项上限，请分批补取')
    native=source.get('nativeDocumentId')
    if not native:
        kind,token=urllib.parse.urlparse(source['url']).path.strip('/').split('/')[:2]
        native=call(['wiki','+node-get','--node-token',source['url']])['obj_token'] if kind=='wiki' else token
    original=normalized.setdefault('original',{}).setdefault('nativeComponents',[]);known={block['id'] for block in normalized['blocks']}
    for component in targets:
        try:
            document=component.get('source-token') or native;block=component.get('original-block-id') or component['id']
            if not re.fullmatch('[a-zA-Z0-9_-]+',document) or not re.fullmatch('[a-zA-Z0-9_-]+',block):raise RuntimeError('组件原生标识无效')
            result=call(['api','GET','/open-apis/docx/v1/documents/'+document+'/blocks/'+block])['block']
            if result.get('block_id')!=block:raise RuntimeError('组件返回标识与指定原文块不同')
            original.append({'documentId':document,'blockId':block,'original':result})
            data=result.get('add_ons',{}).get('record')
            if data:
                try:data=json.loads(data)
                except ValueError:pass
                component['nativeAcquired']=True
                if component['id'] not in known:
                    normalized['blocks'].append({'id':component['id'],'type':'platform-component','componentType':'add_ons','heading':component.get('heading',''),
                      'text':'插件组件原始配置\n'+json.dumps(data,ensure_ascii=False),'componentData':data,'sourceBlockId':block,'nativeDocumentId':document})
                    known.add(component['id'])
            else:
                component['nativeRecordSaved']=True
                component['nativeError']='原生接口已返回组件引用，但未返回内嵌内容'
        except Exception as error:component['nativeError']=str(error)[:400]
    unread=normalized['source'].setdefault('coverage',{}).setdefault('unread',{})
    for kind in ('isv','calendar_event','iframe'):
        count=sum(component.get('type')==kind and not component.get('nativeAcquired') and component.get('resolved')!='true' for component in components)
        if count:unread[kind]=count
        else:unread.pop(kind,None)
    layout=normalized.get('layout',{}).get('blockOrder')
    if not layout and original:
        try:layout=[node.get('id') for node in ET.fromstring('<root>'+normalized['original']['xml']+'</root>').iter() if node.get('id')]
        except (ET.ParseError,KeyError):layout=[]
    if layout:
        order={key:index for index,key in enumerate(layout)};normalized['blocks'].sort(key=lambda block:order.get(block['id'],len(order)))
