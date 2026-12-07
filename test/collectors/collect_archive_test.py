import base64,json,pathlib,sys,tempfile,unittest
from unittest.mock import patch
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/'scripts'/'collectors'))
import collect_archive as c

class CollectorTest(unittest.TestCase):
    def test_cli_errors_are_structured_on_stdout(self):
        from types import SimpleNamespace
        with patch.object(c.subprocess,'run',return_value=SimpleNamespace(returncode=1,stdout='{"ok":false,"data":{"minutes":[]}}',stderr='progress only')):
            with self.assertRaisesRegex(RuntimeError,'飞书读取失败'):c.call(['minutes'],'.')
    def config(self):return {'collectorId':'test','window':{'start':'2026-10-30T00:00:00+08:00','end':'2026-11-06T00:00:00+08:00'},'sources':[{'key':k,'kind':k,'title':k} for k in ('document','chat','meeting')]}
    def test_failed_source_resumes_without_duplicate_bundles_and_parts_reassemble(self):
        state={'fail':True}
        def capture(source,*_):
            if source['kind']=='chat' and state['fail']:raise RuntimeError('权限不足')
            return {'source':{'capturedAt':c.now()},'blocks':[{'id':'x','text':'原文'+source['key']}],'media':[]},{}
        with tempfile.TemporaryDirectory() as root,patch.object(c,'document',capture),patch.object(c,'chat',capture),patch.object(c,'meeting',capture):
            first=c.collect(self.config(),root);self.assertEqual(first['status'],'partial');self.assertEqual(first['bundles'],2)
            state['fail']=False;second=c.collect(self.config(),root);self.assertEqual(second['status'],'complete');self.assertEqual(second['bundles'],3)
            self.assertEqual(c.collect(self.config(),root)['bundles'],3)
            outbox=pathlib.Path(root)/'archive/outbox';entries=json.loads((outbox/'index-0.json').read_text())
            for entry in entries:
                folder=outbox/'bundles'/entry['id'];m=json.loads((folder/'manifest.json').read_text());raw=b''.join(base64.b64decode((folder/f'part-{i}.txt').read_bytes()) for i in range(m['parts']))
                self.assertEqual(c.sha(raw),entry['id']);self.assertEqual(len(raw),m['bytes']);self.assertEqual(json.loads(raw)['collectorId'],'test')
    def test_pagination_requires_progress(self):
        with patch.object(c,'call',return_value={'messages':[],'has_more':True,'page_token':'same'}):
            with self.assertRaisesRegex(RuntimeError,'游标'):c.pages(['im'],'.','messages')
    def test_thread_records_are_deduplicated_and_bounded(self):
        def call(args,cwd):
            if c.MESSAGE_PATH in args:
                return {'items':[{'message_id':'new','chat_id':'oc_test','create_time':'1793592000000','update_time':'1793592000000','deleted':False,'updated':False,'content':'回复','thread_id':'omt_one'}],'has_more':False}
            if '+threads-messages-list' in args:return {'messages':[{'message_id':'new','create_time':'2026-11-02 12:00','content':'回复'},{'message_id':'old','create_time':'2026-10-01 12:00','content':'窗外'}],'has_more':False}
            return {'messages':[{'message_id':'new','create_time':'2026-11-02 12:00','content':'回复','thread_id':'omt_one'}],'has_more':False}
        with tempfile.TemporaryDirectory() as root,patch.object(c,'call',call),patch.object(c,'command_flags',return_value={'--chat-id','--thread','--start','--end','--order','--page-size','--page-token','--format','--download-resources'}):
            n,_=c.chat({'title':'群','chatId':'oc_test'},self.config()['window'],root)
            self.assertEqual(len(n['blocks']),1);self.assertEqual(len(n['original']['messages']),1);self.assertNotIn('窗外',json.dumps(n,ensure_ascii=False))
    def test_resource_cannot_escape_workspace(self):
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaisesRegex(RuntimeError,'路径'):c.resource('../other',root)
    def test_deleted_files_and_empty_system_events_remain_in_the_timeline(self):
        messages=[
            {'message_id':'removed','msg_type':'file','deleted':True,'resources':[{'error':'removed'}]},
            {'message_id':'event','msg_type':'system','content':None},
        ]
        def fetch():
            rows=[dict(row,create_time='2026-11-02 12:00') for row in messages]
            native = [dict(row,create_time='1793592000000',update_time='1793592000000',updated=False,deleted=row.get('deleted',False)) for row in rows]
            with patch.object(c,'message_args',return_value=(['read'],True)), patch.object(c,'pages',return_value=(rows,[])), patch.object(c,'raw_chat_pages',return_value=(native,[])):
                return c.chat({'title':'群','chatId':'oc_test'},self.config()['window'],'.')[0]
        saved=fetch()
        self.assertTrue(saved['source']['coverage']['attachmentsCoverage']['complete'])
        self.assertEqual(saved['blocks'][0]['messageType'],'system')
        self.assertEqual(saved['blocks'][0]['text'],'')
        self.assertTrue(saved['blocks'][1]['deleted'])
        messages.append({'message_id':'missing','msg_type':'image'})
        self.assertFalse(fetch()['source']['coverage']['attachmentsCoverage']['complete'])
    def test_raw_milliseconds_and_bounded_single_lookup_beat_shortcut_and_stale_payloads(self):
        source={'title':'群','chatId':'oc_bounded'}
        start='1793592000000';window=self.config()['window'];calls=[]
        def row(identifier,text,update,**flags):
            return {'message_id':identifier,'chat_id':source['chatId'],'msg_type':'text','body':{'content':json.dumps({'text':text})},
                    'create_time':start,'update_time':update,'updated':update!=start,'deleted':False,**flags}
        edited=row('om_edit','新版','1793592004378')
        withdrawn=row('om_deleted','旧撤回词','1793592154588',deleted=True)
        missing=row('om_thread','快捷旧词',start)
        missing.pop('update_time')
        conflict=[row('om_conflict','甲',start),row('om_conflict','乙',start)]
        unknown_time=row('om_time','未核时间',start);unknown_time.pop('create_time')
        native=[edited,withdrawn,missing,*conflict,unknown_time,row('om_stale','迟到的修订',start)]
        hints=[{'id':'om_old','createdAt':start},{'id':'om_out','createdAt':'2025-01-01T00:00:00Z'},
               {'id':'om_stale','createdAt':start,'revision':1793592004378,'digest':'current'}]
        companion=[dict(row,create_time='2026-11-02 12:00',update_time='2026-11-02 12:00',content='快捷旧词') for row in native]
        def read(args,cwd):
            calls.append(args);key=args[2].split('/')[-1]
            self.assertNotIn(key,['om_edit','om_deleted','om_out'])
            return {'items':[row(key,'已核对 '+key,'1793592004378')]}
        with patch.object(c,'message_args',return_value=(['shortcut'],False)),patch.object(c,'pages',return_value=(companion,[])), \
             patch.object(c,'raw_chat_pages',return_value=(native,[])),patch.object(c,'call',side_effect=read):
            saved,assets=c.chat(source,window,'.',parts=['messages'],known_messages=hints)
        by_id={block['messageId']:block for block in saved['blocks']}
        self.assertEqual(by_id['om_edit']['updatedAt'],'1793592004378')
        self.assertEqual(by_id['om_edit']['text'],'新版')
        self.assertTrue(by_id['om_deleted']['deleted'])
        self.assertNotIn('旧撤回词',json.dumps(saved,ensure_ascii=False))
        self.assertEqual(by_id['om_thread']['revisionSource'],'message')
        self.assertEqual(by_id['om_conflict']['text'],'已核对 om_conflict')
        self.assertEqual(by_id['om_time']['revisionSource'],'message')
        self.assertEqual(by_id['om_stale']['updatedAt'],'1793592004378')
        self.assertEqual({cmd[2].split('/')[-1] for cmd in calls},{'om_thread','om_conflict','om_old','om_time','om_stale'})
        self.assertFalse(assets)

    def test_single_message_cannot_admit_other_chat_or_outside_half_open_window(self):
        source={'chatId':'oc_allowed'}
        window={'start':'2026-11-02T04:00:00Z','end':'2026-11-02T04:01:00Z'}
        stamp=str(int(c.parse_time(window['start']).timestamp()*1000))
        hints=[{'id':key,'createdAt':stamp} for key in ['om_foreign','om_late','om_unknown']]
        def read(args,cwd):
            key=args[2].split('/')[-1]
            if key=='om_unknown':raise RuntimeError('禁止读取')
            return {'items':[{'message_id':key,'chat_id':'oc_other' if key=='om_foreign' else 'oc_allowed',
                              'create_time':str(int(stamp)+60000) if key=='om_late' else stamp,'content':'不可见'}]}
        why=[]
        with patch.object(c,'call',side_effect=read):
            items=c.message_candidates(source,window,'.',[],[],hints,lambda row:c.inside(row['create_time'],window),why)
        self.assertEqual([row['message_id'] for row in items],['om_unknown'])
        self.assertTrue(items[0]['revisionUncertain'])
        self.assertNotIn('不可见',json.dumps(items,ensure_ascii=False))
        self.assertTrue(why)
    def test_forwarded_parent_and_skipped_message_are_independent(self):
        window = self.config()['window']
        source = {'chatId':'oc_fixture','title':'演示群'}
        stamp = '1793592000000'
        def raw(key,kind='text',**fields):
            return {'message_id':key,'chat_id':'oc_fixture','msg_type':kind,'create_time':stamp,
                    'update_time':stamp,'updated':False,'deleted':False,'body':{'content':'正常原文'},**fields}
        before,after = raw('om_a'),raw('om_z')
        parent = raw('om_good','merge_forward',updated=True)
        conflict = raw('om_conflict','merge_forward')
        child = raw('om_child',upper_message_id='om_good',chat_id='oc_origin',body={'content':'转发副本'})
        gone = raw('om_deleted',upper_message_id='om_good',deleted=True,body={'content':'已撤回的旧正文'})
        unrelated = raw('om_other',upper_message_id='om_other_parent',body={'content':'无关原文'})
        def single(args,cwd):
            if args[2].endswith('/om_good'):
                return {'items':[child,parent,gone,dict(parent),unrelated]}
            return {'items':[conflict,dict(conflict,updated=True,body={'content':'冲突正文'})]}
        prior = [{'id':row['message_id'],'createdAt':stamp,'uncertain':True} for row in [parent,conflict]]
        with patch.object(c,'message_args',return_value=(['read'],False)),patch.object(c,'pages',return_value=([],[])), \
             patch.object(c,'raw_chat_pages',return_value=([before,parent,child,conflict,after],[])),patch.object(c,'call',side_effect=single):
            result,_=c.chat(source,window,'.',parts=['messages'],known_messages=prior)
        blocks={b['messageId']:b for b in result['blocks']}
        self.assertEqual(set(blocks),{'om_a','om_z','om_good','om_conflict'})
        self.assertEqual([blocks[k]['text'] for k in ['om_a','om_z']],['正常原文','正常原文'])
        self.assertTrue(blocks['om_good']['edited'])
        self.assertEqual(len(blocks['om_good']['forwardedMessages']),2)
        self.assertTrue(blocks['om_conflict']['revisionUncertain'])
        self.assertEqual(blocks['om_conflict']['text'],'')
        evidence=result['source']['coverage']['messageIssues']
        self.assertEqual([(i['rule'],i['parents'],i['distinctParents']) for i in evidence],[('conflicting_parent',2,2)])
        saved=json.dumps(result,ensure_ascii=False)
        for forbidden in ('已撤回的旧正文','无关原文','冲突正文','oc_origin'):
            self.assertNotIn(forbidden,saved)
        with patch.object(c,'call',side_effect=single) as read,patch.object(c,'raw_chat_pages',side_effect=AssertionError('不应重跑群聊')), \
             patch.object(c,'message_args',side_effect=AssertionError('不应重读列表')):
            repair,_=c.chat(source,window,'.',parts=['messages'],target_message=prior[0])
        self.assertEqual(read.call_count,1)
        self.assertEqual([b['messageId'] for b in repair['blocks']],['om_good'])
        self.assertEqual(repair['original']['singleMessageId'],'om_good')

    def test_single_timeout_keeps_its_diagnosis_and_does_not_block_the_next_message(self):
        source={'title':'群','chatId':'oc_fixture'}
        stamp='1793592000000'
        def row(key):
            return {'message_id':key,'chat_id':source['chatId'],'create_time':stamp,'update_time':stamp,
                    'updated':False,'deleted':False,'msg_type':'text','content':'正常正文'}
        for failure in (c.CliReadError({'type':'network','subtype':'timeout','message':'含有本地路径的错误','exit':4}),
                        c.subprocess.TimeoutExpired(['read'],180)):
            with self.subTest(failure=type(failure).__name__),patch.object(c,'message_args',return_value=(['read'],False)), \
                 patch.object(c,'pages',return_value=([],[])),patch.object(c,'raw_chat_pages',return_value=([row('om_a'),row('om_lookup'),row('om_z')],[])), \
                 patch.object(c,'call',side_effect=failure):
                snapshot,_=c.chat(source,self.config()['window'],'.',parts=['messages'],known_messages=[{'id':'om_lookup','createdAt':stamp}])
                self.assertEqual([block['text'] for block in snapshot['blocks']],['正常正文','','正常正文'])
                issue,=snapshot['source']['coverage']['messageIssues']
                self.assertEqual((issue['rule'],issue['messageId']),('lookup_timeout','om_lookup'))
                self.assertFalse('本地路径' in json.dumps(issue,ensure_ascii=False))
                self.assertTrue(snapshot['source']['coverage']['paginationComplete'])

    def test_fragment_size_stays_below_workspace_limit(self):
        with tempfile.TemporaryDirectory() as root:
            outbox=pathlib.Path(root);bid=c.publish(outbox,{'text':'中'*500000});folder=outbox/'bundles'/bid
            self.assertTrue(all(p.stat().st_size<1000000 for p in folder.iterdir()))
if __name__=='__main__':unittest.main()
