import json,pathlib,sys,unittest
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/'scripts'/'collectors'))
from native_docx import current_graph,normalize_graph
from synced_native import acquire
from collect_archive import coverage_complete

class NativeDocumentTest(unittest.TestCase):
    def test_file_size_is_from_native_or_matching_platform_attachment(self):
        files=[{'block_id':key,'block_type':23,'file':value} for key,value in (
            ('large',{'token':'video'}), ('replaced',{'token':'new'}), ('small',{'token':'pdf','size':0}))]
        graph={'rootId':'doc','blocks':[{'block_id':'doc','block_type':1,'children':[f['block_id'] for f in files]},*files]}
        xml='<figure><source id="large" token="video" size="883949655" mime="video/mp4"/></figure><source id="replaced" token="old" size="999999999"/><source id="small" token="pdf" size="100"/>'
        large,replaced,small=normalize_graph({},graph,xml)['components']
        self.assertEqual((large['declaredSize'],large['mime']),(883949655,'video/mp4'))
        self.assertNotIn('declaredSize',replaced)
        self.assertEqual(small['declaredSize'],0)

    def test_current_root_membership_pagination_and_table_provenance(self):
        nodes=[{'block_id':'doc','block_type':1,'children':['table'],'page':{'elements':[]}},
          {'block_id':'table','block_type':31,'children':['cell'],'table':{'cells':['cell'],'property':{'row_size':1,'column_size':1}}},
          {'block_id':'cell','block_type':32,'children':['text','image']},
          {'block_id':'text','block_type':2,'text':{'elements':[{'text_run':{'content':'当前表格'}}]}},
          {'block_id':'image','block_type':27,'image':{'token':'img'}},
          {'block_id':'orphan','block_type':2,'text':{'elements':[{'text_run':{'content':'已移出范围'}}]}}]
        def call(args):
            if args[2].endswith('/blocks'):
                params=json.loads(args[4]);return {'items':nodes[3:] if params.get('page_token') else nodes[:3],'has_more':not bool(params.get('page_token')),'page_token':'next'}
            return {'document':{'document_id':'doc','revision_id':9}}
        graph=current_graph('doc',call);result=normalize_graph({},graph,'<synced_reference id="phantom" src-token="unauthorized"/>')
        self.assertEqual(graph['unreachableCount'],1)
        self.assertFalse(any(block['id']=='orphan' for block in result['blocks']))
        self.assertEqual(result['blocks'][0]['cells'],['当前表格'])
        self.assertEqual(result['blocks'][1]['id'],'text')
        self.assertEqual(result['blocks'][1]['cellId'],'cell')
        self.assertEqual(result['components'][0]['token'],'img')
        self.assertFalse(any(item['id']=='phantom' for item in result['components']))

    def test_revision_change_and_missing_child_rejected(self):
        calls=[0]
        def call(args):
            if args[2].endswith('/blocks'):return {'items':[{'block_id':'doc','children':['missing'],'block_type':1}],'has_more':False}
            calls[0]+=1;return {'document':{'document_id':'doc','revision_id':calls[0]}}
        with self.assertRaisesRegex(RuntimeError,'已更新'):current_graph('doc',call)
        def stable(args):return {'document':{'document_id':'doc','revision_id':1}} if not args[2].endswith('/blocks') else {'items':[{'block_id':'doc','children':['missing'],'block_type':1}],'has_more':False}
        with self.assertRaisesRegex(RuntimeError,'未返回的子块'):current_graph('doc',stable)

    def test_unsupported_component_requires_exact_sdk_identity(self):
        graph={'rootId':'doc','blocks':[{'block_id':'doc','block_type':1,'children':['html','unknown']},{'block_id':'html','block_type':999},{'block_id':'unknown','block_type':999}]}
        result=normalize_graph({},graph,'<html5-block id="html" data-ref="resource"/><p id="unknown">猜测内容</p>',{'resource':{'asset':'abc.bin'}})
        self.assertEqual(result['components'][0]['captured-asset'],'abc.bin')
        self.assertNotIn('猜测内容',json.dumps(result['blocks'],ensure_ascii=False))
        self.assertTrue(result['components'][1]['nativeRecordSaved'])

    def test_shared_subtree_never_reads_document_or_follows_nested_reference(self):
        calls=[]
        nodes=[{'block_id':'root','block_type':49,'children':['text','nested']},
          {'block_id':'text','block_type':2,'text':{'elements':[{'text_run':{'content':'已授权引用块'}}]}},
          {'block_id':'nested','block_type':50,'reference_synced':{'source_document_id':'other','source_block_id':'unapproved'}}]
        def call(args):
            calls.append(args[2]);self.assertEqual(args[2],'/open-apis/docx/v1/documents/shared/blocks/root/children')
            self.assertTrue(json.loads(args[4])['with_descendants'])
            return {'items':nodes,'has_more':False}
        component={'id':'host-ref','type':'synced_reference','src-token':'shared','src-block-id':'root'}
        excluded={'id':'excluded','type':'synced_reference','src-token':'excluded-doc','src-block-id':'excluded-root'}
        body={'source':{'coverage':{'complete':False}},'blocks':[],'components':[component,excluded],'people':[],'original':{}}
        policy={'allowedSyncedBlocks':[{'documentId':'shared','blockId':'root'},{'documentId':'excluded-doc','blockId':'excluded-root'}],
          'excludedComponents':[{'componentId':'excluded','documentId':'excluded-doc','blockId':'excluded-root','reason':'用户排除'}]}
        self.assertTrue(acquire(body,policy,call));self.assertEqual(len(calls),2)
        self.assertEqual(body['blocks'][0]['embeddedSource']['blockId'],'text')
        self.assertTrue(component['nativeAcquired']);self.assertTrue(excluded['excluded'])
        self.assertEqual(body['source']['coverage']['unread']['synced_reference'],1)
        captured=body['original']['syncedNativeReferences'][0]
        self.assertEqual(captured['graph']['revisionBasis'],'two_identical_complete_subtree_reads')
        # A failed refresh keeps the old immutable evidence but reports a gap.
        acquire(body,policy,lambda args:(_ for _ in ()).throw(RuntimeError('权限改变')))
        self.assertEqual(body['original']['syncedNativeReferences'][0],captured)
        self.assertEqual(body['blocks'][0]['text'],'已授权引用块')
        # Withdrawing the parent removes its copied fragment, without another read.
        policy['excludedComponents'].append({'componentId':'host-ref','documentId':'shared','blockId':'root','reason':'用户撤出'})
        acquire(body,policy,call);self.assertEqual(body['blocks'],[]);self.assertEqual(body['original']['syncedNativeReferences'],[])

    def test_subtree_change_and_stale_completion_flag(self):
        calls=[0]
        def call(args):
            calls[0]+=1
            return {'items':[{'block_id':'root','block_type':2,'text':{'elements':[{'text_run':{'content':str(calls[0])}}]}}],'has_more':False}
        with self.assertRaisesRegex(RuntimeError,'内容发生变化'):current_graph('doc',call,root_id='root')
        self.assertFalse(coverage_complete({'complete':False}))
        self.assertTrue(coverage_complete({'complete':False},refresh=True))
        self.assertFalse(coverage_complete({'complete':False,'unread':{'file':1}},refresh=True))

if __name__=='__main__':unittest.main()
