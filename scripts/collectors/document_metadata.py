"""Check only the registered resource's online revision and modification time."""
import datetime,json,pathlib,sys,urllib.parse
from collect_archive import cli_result

def check(source, *, verify_modified=False, include_references=False):
    path=urllib.parse.urlparse(source['url']).path.strip('/').split('/')
    def call(args):return cli_result(args,pathlib.Path.cwd())['data']
    if source.get('bitable') and path[0]!='wiki':
        from capture_bitable import read_page,read_view,scope_args,view_revision
        args=[option for group in scope_args(source) for option in group]
        kind,token='bitable',source['bitable']['baseToken']
    elif len(path)==2 and path[0] in ('docx','wiki','sheets','slides'):
        kind,token=path
    else:raise ValueError('该来源不支持文档版本检查')
    if kind=='wiki':
        node=call(['wiki','+node-get','--node-token',source['url']]);kind=node['obj_type'];token=node['obj_token']
    if kind=='bitable' and path[0]=='wiki':
        scope=source.get('registrationScope') or {}
        if scope.get('kind')!='view':raise ValueError('未核实的数据表视图')
        source={**source,'nativeKind':kind,'nativeToken':token,'bitable':{'baseToken':token,'tableId':scope['table'],'viewId':scope['view']}}
        from capture_bitable import read_page,read_view,scope_args,view_revision
        args=[option for group in scope_args(source) for option in group]
    def revision():
        if kind=='docx':return call(['api','GET','/open-apis/docx/v1/documents/'+token])['document']['revision_id']
        if kind in ('sheet','sheets'):return call(['sheets','+workbook-info','--spreadsheet-token',token]).get('revision')
        if source.get('bitable'):return view_revision(read_view(call,args,source['bitable']['viewId']),read_page(call,args,0,1))
        return None
    def metadata():
        response=call(['drive','metas','batch_query','--params','{"user_id_type":"open_id"}','--data',json.dumps({'request_docs':[{'doc_token':token,'doc_type':'sheet' if kind=='sheets' else kind}],'with_url':True})])
        rows=response.get('metas',[])
        if len(rows)!=1 or rows[0].get('doc_token')!=token or rows[0].get('doc_type')!={'sheets':'sheet'}.get(kind,kind):raise RuntimeError('未取得指定文档的元信息，不能判断同步情况')
        return rows[0]
    before=revision();meta=metadata();after=revision()
    if before!=after:raise RuntimeError('检查期间在线文档发生变化，请稍后重新检查')
    modified=meta.get('latest_modify_time')
    if verify_modified and modified!=metadata().get('latest_modify_time'):
        raise RuntimeError('检查期间在线文档修改时间发生变化，请稍后重新检查')
    extra = {}
    if include_references:
        if kind != 'docx' or after is None:
            raise ValueError('仅已登记的飞书文档可以核对原文引用')
        from native_docx import current_graph
        graph = current_graph(token, call)
        if str(graph['revision']) != str(after):
            raise RuntimeError('核对引用期间文档修订号已变化')
        references = []
        for row in graph['blocks']:
            ref = row.get('reference_synced') or {}
            if ref.get('source_document_id') and ref.get('source_block_id'):
                references.append({'componentId': row['block_id'], 'documentId': ref['source_document_id'],
                                   'blockId': ref['source_block_id']})
        extra['references'] = references
    return {**extra,'identity':source['identity'],'nativeToken':token,'nativeKind':kind,'revision':after,
      'modifiedAt':datetime.datetime.fromtimestamp(int(modified),datetime.timezone.utc).isoformat() if modified else None,
      'checkedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'ownerId':meta.get('owner_id'),
      'latestModifyUser':meta.get('latest_modify_user'),'title':meta.get('title'),'author':None,'authorBasis':'not_returned_by_platform','original':meta}

if __name__=='__main__':
    try:print(json.dumps({'ok':True,'result':check(json.load(sys.stdin),include_references='--references' in sys.argv[1:])},ensure_ascii=False))
    except Exception as error:print(json.dumps({'ok':False,'error':str(error)[:600]},ensure_ascii=False));sys.exit(1)
