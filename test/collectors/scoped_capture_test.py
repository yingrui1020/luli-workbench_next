import pathlib,sys,tempfile,unittest,subprocess,json
from unittest.mock import patch
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/'scripts'/'collectors'))
import capture_registered_source as capture
import supplement_source as supplement
import capture_source as documents
from parse_sources import normalize
from html_source import literal_data,archive_html,attach_html
from native_components import acquire as acquire_components
from capture_bitable import capture_view, VIEW_QUERY
import lark_identity
import feishu_dictionary
from collect_archive import CliReadError

class ScopedCaptureTest(unittest.TestCase):
    def test_large_video_and_named_video_zip_link_to_the_document_other_archives_stay_pending(self):
        names = ['Training.MOV', 'Webinar.mp4.zip', 'campaign.zip', 'budget.xlsx']
        rows = [{'type': 'file', 'id': 'block' + str(i), 'sourceBlockId': 'block' + str(i),
                 'token': 'token' + str(i), 'name': name, 'declaredSize': 120 * 2**20}
                for i, name in enumerate(names)]
        document = {'source': {'url': 'https://example.larkoffice.com/wiki/original', 'coverage': {}},
                    'components': rows}
        with tempfile.TemporaryDirectory() as root, patch('collect_archive.cli_result') as download:
            supplement.acquire_files(document, root, {'attachments'})
        download.assert_not_called()
        self.assertEqual(document['source']['coverage'], {'unread': {'file': 2}, 'linkedVideoAttachments': 2})
        for i, row in enumerate(document['attachments']):
            self.assertEqual(row['sourceLink'], document['source']['url'] + '#block' + str(i))
            self.assertNotIn('asset', row)
            if i < 2:self.assertEqual(row['representation'], 'source_link')
            else:self.assertEqual(row['archiveState'], 'pending')

    def test_incomplete_original_cannot_be_reused_or_marked_saved(self):
        normalized = {
            'source': {'coverage': {}},
            'components': [{'id': 'clip', 'type': 'file', 'token': 'same', 'declaredSize': 64}],
            'attachments': [{'id': 'clip', 'token': 'same', 'asset': 'previous.bin', 'size': 4}],
        }
        def truncated(args, cwd, **kwargs):
            path = pathlib.Path(cwd) / 'download'
            path.write_bytes(b'part')
            return {'data': {'saved_path': str(path)}}

        with tempfile.TemporaryDirectory() as root, patch('collect_archive.cli_result', side_effect=truncated) as read:
            supplement.acquire_files(normalized, root, {'attachments'})
        read.assert_called_once()
        row, = normalized['attachments']
        self.assertNotIn('asset', row)
        self.assertEqual(normalized['source']['coverage']['unread']['file'], 1)
        self.assertIn('大小', row['error'])

    def test_new_document_revision_retains_only_current_file_identities(self):
        normalized = {
            'documentRepresentation': 'native-current-v1',
            'source': {'coverage': {}},
            'components': [
                {'id': 'kept', 'type': 'file', 'token': 'same'},
                {'id': 'changed', 'type': 'file', 'token': 'replacement'},
            ],
            'attachments': [
                {'id': 'kept', 'type': 'file', 'token': 'same', 'asset': 'verified.bin'},
                {'id': 'changed', 'type': 'file', 'token': 'old', 'asset': 'old.bin'},
                {'id': 'removed', 'type': 'file', 'token': 'gone', 'asset': 'removed.bin'},
            ],
        }
        def download(args, cwd, **kwargs):
            self.assertEqual(args[args.index('--token') + 1], 'replacement')
            path = pathlib.Path(cwd) / 'download'
            path.write_bytes(b'replacement file')
            return {'data': {'saved_path': str(path)}}

        with tempfile.TemporaryDirectory() as root, patch('collect_archive.cli_result', side_effect=download) as read:
            supplement.acquire_files(normalized, root, {'attachments'})
        read.assert_called_once()
        files = {row['id']: row for row in normalized['attachments']}
        self.assertEqual(set(files), {'kept', 'changed'})
        self.assertEqual(files['kept']['asset'], 'verified.bin')
        self.assertNotEqual(files['changed']['asset'], 'old.bin')

    def test_document_archives_body_and_small_file_once_when_other_files_exceed_limit(self):
        source={'kind':'document','identity':'source','url':'https://example.larkoffice.com/docx/doc'}
        xml='<source id="large" token="video" size="883949655"/>'
        original={'source':{**source,'coverage':{}},'original':{'xml':xml},'blocks':[{'id':'body','text':'本届商家培训'}],
                  'components':[{'id':key,'token':token,'type':'file'} for key,token in [('large','video'),('small','pdf'),('unknown','audio')]]}
        calls=[]
        def read(args,cwd):
            token=args[args.index('--token')+1];calls.append(token)
            path=cwd/'file'
            if token=='pdf':path.write_bytes(b'course')
            elif token=='audio':
                with path.open('wb') as stream:stream.truncate(supplement.DOCUMENT_ATTACHMENT_LIMIT+1)
            else:self.fail('已知超限文件不应发起下载')
            return {'data':{'saved_path':str(path)}}
        def first_capture(options,**kwargs):
            return supplement.enrich(original['source'],original,options['dataRoot'],options['captureParts'],**kwargs)
        with tempfile.TemporaryDirectory() as staged,patch.object(capture,'capture',side_effect=first_capture),\
                patch('synced_native.acquire',return_value=True),patch('collect_archive.cli_result',side_effect=read),\
                patch.object(capture,'annotate_dictionary'):
            result=capture.collect({'source':source,'policy':{'parts':['body','attachments']},'assetStagingRoot':staged})
            self.assertEqual(calls,['pdf','audio'])
            normalized=result['normalized'];by_id={item['id']:item for item in normalized['attachments']}
            self.assertIn('883949655',by_id['large']['error'])
            self.assertIn('80 MiB',by_id['unknown']['error'])
            self.assertEqual(normalized['source']['coverage']['unread']['file'],2)
            self.assertFalse(normalized['source']['coverage']['completeWithinScope'])
            self.assertEqual(normalized['blocks'][0]['text'],'本届商家培训')
            name=by_id['small']['asset']
            self.assertEqual(result['assets'],[{'name':name,'staged':True,'size':6}])
            self.assertEqual((pathlib.Path(staged)/name).read_bytes(),b'course')

    def test_dictionary_discovers_unlisted_and_ambiguous_terms_in_selected_blocks(self):
        blocks=[{'id':'a','text':'核对 QXR。'},{'id':'b','text':'QXR 排期。'},{'id':'c','text':'另见 QXR。'}]
        snapshot={'source':{'coverage':{'complete':True}},'blocks':blocks}
        details=[]
        def read(method,path,payload,timeout):
            if method=='POST':
                text=payload['text']
                self.assertEqual(text,'\n'.join(b['text'] for b in blocks))
                phrase=lambda a,b:{'name':'QXR','entity_ids':['id_x','id_y','id_x'],'span':{'start':a,'end':b}}
                first=text.index('QXR')
                last=text.encode().rindex(b'QXR')
                return {'phrases':[phrase(first,first+3),phrase(last,last+3),
                        {'name':'。\nQXR','entity_ids':['outside'],'span':{'start':first+3,'end':first+8}}]}
            entity=path.split('/')[-1];details.append(entity)
            return {'entity':{'id':entity,'main_keys':[{'key':'QXR'}],'aliases':[{'key':'全称'}],'rich_text':'<p>该业务的定义 '+entity+'</p>'}}
        feishu_dictionary.annotate(snapshot,None,read)
        self.assertEqual(details,['id_x','id_y'])
        self.assertEqual([m['entityId'] for m in blocks[0]['dictionaryMentions']],details)
        self.assertEqual(blocks[0]['dictionaryMentions'],blocks[2]['dictionaryMentions'])
        self.assertNotIn('dictionaryMentions',blocks[1])
        self.assertEqual(snapshot['dictionaryCards']['id_y']['definitions'],['该业务的定义 id_y'])
        self.assertEqual(snapshot['source']['coverage']['dictionary']['state'],'complete')

    def test_dictionary_refresh_and_partial_recovery_preserve_original_text(self):
        import copy
        base={'source':{'coverage':{'complete':True}},'blocks':[{'id':'a','text':'XAB'+'甲'*997},{'id':'b','text':'YAB'}]}
        version='原释义'
        def read(method,path,payload,timeout):
            if method=='POST':
                name=payload['text'][:3]
                return {'phrases':[{'name':name,'entity_ids':[name],'span':{'start':0,'end':3}}]}
            key=path.split('/')[-1]
            return {'entity':{'id':key,'main_keys':[{'key':key}],'description':version}}
        def interrupted(method,path,payload,timeout):
            if path.endswith('/YAB'):raise TimeoutError()
            return read(method,path,payload,timeout)
        first=copy.deepcopy(base)
        feishu_dictionary.annotate(first,None,interrupted)
        self.assertEqual(first['source']['coverage']['dictionary']['nextBatch'],1)
        resumed=copy.deepcopy(base);calls=[]
        def resume_read(method,path,payload,timeout):
            calls.append(payload['text'] if payload else path)
            return read(method,path,payload,timeout)
        feishu_dictionary.annotate(resumed,first,resume_read)
        self.assertEqual(calls,['YAB','/open-apis/lingo/v1/entities/YAB'])
        self.assertEqual(set(resumed['dictionaryCards']),{'XAB','YAB'})
        version='新释义'
        updated=copy.deepcopy(base)
        feishu_dictionary.annotate(updated,resumed,read)
        self.assertEqual(updated['dictionaryCards']['XAB']['definitions'],['新释义'])
        self.assertEqual(resumed['dictionaryCards']['XAB']['definitions'],['原释义'])
        denied=copy.deepcopy(base);attempts=[]
        def missing(*args):
            attempts.append(True)
            raise CliReadError({'subtype':'missing_scope','code':99991679})
        feishu_dictionary.annotate(denied,resumed,missing)
        self.assertEqual(len(attempts),1)
        self.assertEqual(denied['source']['coverage']['dictionary']['state'],'permission')
        self.assertTrue(denied['source']['coverage']['complete'])
        self.assertEqual(denied['dictionaryCards'],{})
        self.assertEqual(denied['blocks'],base['blocks'])

    def test_dictionary_input_is_bounded_and_excluded_material_is_never_sent(self):
        text='开'*997+'ABCDEF'+'尾'*1100
        batches=list(feishu_dictionary.text_batches([{'id':'a','text':text}]))
        self.assertTrue(all(len(part)<=1000 for part,_ in batches))
        self.assertTrue(any('ABCDEF' in part for part,_ in batches))
        item={'source':{'id':'d','identity':'source','kind':'document','bitable':True},'policy':{'parts':['body'],'exclude':['受限材料']}}
        original={'source':{'coverage':{}},'blocks':[{'id':'secret','text':'排除的原文'}]}
        with patch.object(capture,'capture',return_value={'normalized':original}),patch.object(capture,'dictionary_reader',side_effect=AssertionError('excluded')):
            result=capture.collect(item)
        self.assertTrue(result['normalized']['source']['coverage']['scopeReviewRequired'])

    def test_registered_capture_uses_dictionary_without_losing_other_cards_when_one_fails(self):
        item={'source':{'id':'d','identity':'source','kind':'document','bitable':True},'policy':{'parts':['body']}}
        original={'source':{'coverage':{'complete':True}},'blocks':[{'id':'position','text':'ABQ'}]}
        def read(method,path,payload,timeout):
            if method=='POST':
                return {'phrases':[{'name':'ABQ','entity_ids':['gone','active'],'span':{'start':0,'end':3}}]}
            if path.endswith('/gone'):raise ValueError('词条未找到')
            return {'entity':{'id':'active','main_keys':[{'key':'ABQ'}],'description':'原文以外的词典释义','rich_text':'<p>新加的适用条件</p>'}}
        with patch.object(capture,'capture',return_value={'normalized':original}),patch.object(capture,'dictionary_reader',return_value=read):
            result=capture.collect(item)['normalized']
        self.assertEqual(result['blocks'][0]['dictionaryMentions'],[{'name':'ABQ','entityId':'active'}])
        self.assertEqual(result['dictionaryCards']['active']['definitions'],['新加的适用条件','原文以外的词典释义'])
        self.assertEqual(result['source']['coverage']['dictionary']['state'],'partial')
        self.assertEqual(result['source']['coverage']['dictionary']['nextBatch'],0)
        self.assertTrue(result['source']['coverage']['complete'])
    def test_bitable_view_keeps_filters_and_visible_fields_across_pages(self):
        url = 'https://example.larkoffice.com/base/Base1?table=tblOne&view=vewVisible&from=share'
        source = {'url':url,'bitable':{'baseToken':'Base1','tableId':'tblOne','viewId':'vewVisible'}}
        filters = {'logic':'and','conditions':[['状态','==','上线']]}
        read_offsets = []
        scope_drift = False

        def run(args):
            self.assertEqual(args[:1], ['base'])
            self.assertEqual(args[args.index('--base-token')+1], 'Base1')
            command = args[1]
            if command == '+base-get':
                return {'base':{'base_token':'Base1','name':'资料库'}}
            self.assertEqual(args[args.index('--table-id')+1], 'tblOne')
            if command == '+table-get':
                return {'table':{'id':'tblOne','name':'排期'},'fields':[
                    {'id':'fldVisible','name':'状态','type':'select'},
                    {'id':'fldHidden','name':'隐藏字段','type':'text'},
                ]}
            self.assertEqual(args[args.index('--view-id')+1], 'vewVisible')
            if command == '+view-get':
                return {'view':{'id':'vewVisible','name':'已上线','type':'grid'}}
            if command == '+view-get-filter':
                return {'filter':filters}
            self.assertEqual(command, '+record-list')
            self.assertNotIn('--filter-json', args)
            offset = int(args[args.index('--offset')+1])
            read_offsets.append(offset)
            return {'query_context':VIEW_QUERY,'rev':12+int(scope_drift and offset>0),'timezone':'Asia/Shanghai',
                    'field_id_list':['fldVisible'],'fields':['状态'],'field_type_list':['select'],
                    'data':[[['上线']]],'record_id_list':['recFirst' if offset==0 else 'recSecond'],'has_more':offset==0}

        snapshot=capture_view(dict(source),run)['normalized']
        original=snapshot['original']['bitable']
        self.assertEqual(read_offsets,[0,1])
        self.assertEqual(original['url'],url)
        self.assertEqual(original['view']['filter'],filters)
        self.assertEqual([field['id'] for field in original['fields']],['fldVisible'])
        self.assertEqual(original['records'],[{'id':'recFirst','values':[['上线']]},{'id':'recSecond','values':[['上线']]}])
        self.assertEqual(snapshot['blocks'][1]['text'],'状态：上线')
        self.assertEqual(snapshot['source']['coverage']['records'],2)
        with self.assertRaisesRegex(RuntimeError,'与已登记的数据表或视图不一致'):
            capture_view({**source,'url':url.replace('vewVisible','vewOther')},run)
        scope_drift = True
        with self.assertRaisesRegex(RuntimeError,'分页期间更新'):
            capture_view(dict(source),run)

    def test_verified_browser_components_are_not_reported_as_unread_again(self):
        normalized={'source':{'coverage':{'unread':{'calendar_event':1}}},'components':[{'id':'calendar','type':'calendar_event','resolved':'true','resolution':{'method':'browser-visible'}}],'blocks':[]}
        acquire_components(normalized,{},lambda args:(_ for _ in ()).throw(AssertionError('不应重新读取已核对组件')))
        self.assertEqual(normalized['source']['coverage']['unread'],{})
    def test_identity_namespace_capability_is_optional_but_never_fabricated(self):
        old_help=subprocess.CompletedProcess([],0,'Flags:\n      --verify   verify identity\n','')
        with patch.object(lark_identity.subprocess,'run',return_value=old_help) as run:
            self.assertIsNone(lark_identity.context('tenant'));self.assertEqual(run.call_count,1)
        new_help=subprocess.CompletedProcess([],0,'Flags:\n      --json     structured JSON output\n','')
        status=subprocess.CompletedProcess([],0,json.dumps({'appId':'cli_fixture','identities':{'user':{'available':True}},'ignoredCredential':'never-copy'}),'')
        with patch.object(lark_identity.subprocess,'run',side_effect=[new_help,status]):
            value=lark_identity.context('tenant');self.assertEqual(value,{'provider':'feishu','tenant':'tenant','scope':'lark-app:cli_fixture'})
            self.assertNotIn('never-copy',json.dumps(value))

    def test_old_mentions_are_qualified_only_after_identical_native_reread(self):
        import copy
        graph={'documentId':'doc','rootId':'doc','revision':1,'blocks':[{'block_id':'doc','block_type':1,'children':['mention']},{'block_id':'mention','block_type':2,'text':{'elements':[{'mention_user':{'user_id':'ou_fixture','name':'原文人员'}}]}}]}
        body={'source':{},'original':{'nativeGraph':graph},'people':[]}
        identity={'provider':'feishu','tenant':'tenant','scope':'lark-app:fixture'}
        with patch('native_docx.current_graph',return_value=copy.deepcopy(graph)):
            self.assertTrue(lark_identity.qualify_native_people(body,identity,None));self.assertEqual(body['people'][0]['account']['scope'],identity['scope'])
            self.assertEqual(body['original']['identityObservation']['method'],'fresh_native_graph_matches_archived_blocks')
            body['original']['nativeGraph']={key:value for key,value in graph.items() if key!='documentId'}
            self.assertTrue(lark_identity.qualify_native_people(body,identity,None))
        changed=copy.deepcopy(graph);changed['blocks'][1]['text']['elements'][0]['mention_user']['user_id']='ou_other_namespace'
        with patch('native_docx.current_graph',return_value=changed):
            with self.assertRaisesRegex(RuntimeError,'未将旧标识绑定'):lark_identity.qualify_native_people(body,identity,None)

    def test_rooms_are_not_counted_as_physical_people(self):
        def call(args,cwd):
            if args[:2]==['vc','+detail']:return {'meetings':[{'meeting_id':'12345678900','topic':'会议'}]}
            return {'meeting':{'id':'12345678900','participant_count_accumulated':'3','participants':[{'id':'ou_a','user_type':1,'first_join_time':'1'},{'id':'ou_b','user_type':1,'first_join_time':'1'},{'id':'room','user_type':2,'first_join_time':'1'}]}}
        with tempfile.TemporaryDirectory() as path,patch.object(capture,'call',side_effect=call):result,_=capture.meeting({'meetingId':'12345678900','title':'会议'},{'parts':[]},pathlib.Path(path))
        self.assertIsNone(result['source']['participantCount']);self.assertEqual(result['source']['participantAccounts'],2);self.assertEqual(result['source']['meetingRooms'],1)
    def test_meeting_update_enriches_only_joined_accounts_and_keeps_scope(self):
        identity={'tenant':'test','provider':'feishu','scope':'app'}
        def read(args,cwd):
            if args[:2]==['vc','+detail']:return {'meetings':[{'meeting_id':'123'}]}
            if args[:2]==['vc','meeting']:
                return {'meeting':{'id':'123','participant_count_accumulated':'3','participants':[
                    {'id':'ou_a','user_type':1,'first_join_time':'1'},{'id':'ou_b','user_type':1,'first_join_time':'8'},
                    {'id':'room','user_type':2,'first_join_time':'1'},{'id':'ou_absent','user_type':1,'first_join_time':'0'}]}}
            self.assertEqual(args[args.index('--user-ids')+1],'ou_a,ou_b')
            return {'users':[{'open_id':'ou_a','localized_name':'林一'},{'open_id':'ou_b','localized_name':'ou_b'},
                             {'open_id':'ou_else','localized_name':'同名'}]}
        with patch.object(capture,'call',side_effect=read):
            result,_=capture.meeting({'meetingId':'123','title':'会议'},{'parts':[]},pathlib.Path('.'),identity=identity)
        self.assertEqual(result['people'],[{'openId':'ou_a','aliases':['林一'],'account':{**identity,'openId':'ou_a'}}])
        roster=result['source']['participantDirectory']
        self.assertEqual(roster['unresolvedOnRead'],1)
        self.assertIsNone(roster['counts']['participantCount'])
        self.assertEqual(roster['members'],[{'id':'ou_a','name':'林一'},{'id':'ou_b','name':''}])

    def test_transcript_keeps_speaker_labels_and_positions(self):
        blocks=capture.transcript_blocks('发言人 1 00:00:01.125\n第一段\n继续发言\n发言人 2 00:00:04.500\n另一段')
        self.assertEqual(len(blocks),2)
        self.assertEqual(blocks[0]['speakerId'],'发言人 1')
        self.assertEqual(blocks[0]['startMs'],1125)
        self.assertEqual(blocks[0]['endMs'],4500)
        self.assertIn('继续发言',blocks[0]['text'])
        self.assertNotEqual(blocks[0]['id'],blocks[1]['id'])

    def test_recording_only_meeting_preserves_verified_vc_timing(self):
        identity={'provider':'feishu','tenant':'test','scope':'app'}
        def read(args,cwd):
            if args[:2]==['vc','+search']:return {'items':[{'id':'123'}]}
            if args[:2]==['vc','+detail']:return {'meetings':[{'meeting_id':'123','minute_token':'recording'}]}
            if args[:2]==['vc','meeting']:return {'meeting':{'id':'123','start_time':'1794801662','end_time':'1794804600','participants':[]}}
            raise AssertionError(args)
        with patch.object(capture,'call',side_effect=read):
            result,_=capture.meeting({'minuteToken':'recording','title':'会议'},{'parts':[]},pathlib.Path('.'),identity=identity)
        self.assertEqual(result['source']['publishedAt'],'2026-11-16T04:01:02+00:00')
        self.assertEqual(result['source']['durationMs'],2938000)
        self.assertEqual(result['source']['participantDirectory']['timing']['durationMs'],2938000)
        self.assertNotIn('durationMs',capture.meeting_timing({'start_time':'100','end_time':'99'}))
        self.assertEqual(capture.meeting_timing({'start_time':'0','end_time':'100'}),{})

    def test_missing_meeting_products_remain_unknown_or_unavailable(self):
        def call(args,cwd):return {'meetings':[{'meeting_id':'12345678900','topic':'会议'}]}
        with tempfile.TemporaryDirectory() as path,patch.object(capture,'call',side_effect=call):
            result,assets=capture.meeting({'meetingId':'12345678900','title':'会议'},{'parts':['transcript','recording']},pathlib.Path(path))
        self.assertFalse(result['source']['coverage']['complete'])
        self.assertEqual(result['source']['coverage']['parts']['recording'],'unknown')
        self.assertEqual(result['blocks'],[])
        self.assertEqual(assets,{})

    def test_explicitly_empty_minutes_are_distinct_from_missing_or_unparsed_data(self):
        entry={'minute_token':'fixture','note_id':'','artifacts':{'summary':'', 'transcript':'2026-11-01 10:00:00 CST|47min 6s\nKeywords:'}}
        def collect():
            with patch.object(capture,'call',return_value={'minutes':[entry]}):
                material,_=capture.meeting({'minuteToken':'fixture','title':'测试会议'},
                    {'parts':['summary','transcript']},pathlib.Path('.'))
            return material['source']['coverage']
        covered=collect()
        self.assertTrue(covered['complete'])
        self.assertEqual(covered['parts']['summary'],'absent')
        self.assertEqual(covered['parts']['transcript'],'absent')
        entry['artifacts']={'transcript':'平台返回的未知格式'}
        self.assertFalse(collect()['complete'])
        self.assertEqual(collect()['parts']['transcript'],'unavailable')
        del entry['note_id']
        entry['artifacts']={'summary':''}
        self.assertEqual(collect()['parts']['summary'],'unavailable')

    def test_minutes_linked_note_supplies_summary_and_real_speech(self):
        def read(args,cwd):
            if args[:2]==['minutes','+detail']:
                return {'minutes':[{'minute_token':'fixture','note_id':'linked-note','artifacts':{'summary':'','transcript':'Keywords:'}}]}
            if args[:2]==['note','+detail']:
                return {'note_display_type':'unified','note_doc_token':'summary-doc'}
            if args[:2]==['docs','+fetch']:return {'document':{'content':'现场决定'}}
            if args[:2]==['note','+transcript']:return {'transcript':'**参会人 00:00:05**\n真实发言'}
            self.fail(args[:2])
        with patch.object(capture,'call',side_effect=read):
            result,_=capture.meeting({'minuteToken':'fixture','title':'会议'},
                {'parts':['summary','transcript']},pathlib.Path('.'))
        self.assertTrue(result['source']['coverage']['complete'])
        self.assertEqual(result['blocks'][0]['text'],'真实发言')
        self.assertEqual(result['source']['transcriptOrigin']['provider'],'lark-note')
        self.assertEqual(result['derived']['summary']['document']['content'],'现场决定')

    def test_unified_note_is_reused_without_treating_summary_as_transcript(self):
        def call(args,cwd):
            if args[:2]==['vc','+detail']:return {'meetings':[{'meeting_id':'12345678900','note_id':'note-1','topic':'会议'}]}
            if args[:2]==['note','+detail']:return {'note_display_type':'unified','note_doc_token':'summary-token'}
            if args[:2]==['note','+transcript']:return {'transcript':'人员 00:00:01.000\n原始逐字稿'}
            if args[:2]==['docs','+fetch']:return {'document':{'content':'平台总结'}}
            raise AssertionError('unexpected read '+str(args))
        with tempfile.TemporaryDirectory() as path,patch.object(capture,'call',side_effect=call):
            result,_=capture.meeting({'meetingId':'12345678900','title':'会议'},{'parts':['transcript','summary']},pathlib.Path(path))
        self.assertTrue(result['source']['coverage']['complete'])
        self.assertIn('原始逐字稿',result['blocks'][0]['text'])
        self.assertNotIn('平台总结',result['blocks'][0]['text'])
        self.assertEqual(result['derived']['summary']['document']['content'],'平台总结')

    def test_excluded_comments_and_images_do_not_trigger_reads(self):
        source={'id':'document','url':'https://example.larkoffice.com/docx/One','coverage':{}}
        normalized={'source':source,'blocks':[{'id':'one','text':'原文'}],'components':[{'type':'image','id':'image'}],'original':{}}
        with tempfile.TemporaryDirectory() as path,patch.object(supplement,'comments',side_effect=AssertionError('comments not requested')),patch.object(supplement,'media_one',side_effect=AssertionError('images not requested')):
            result=supplement.enrich(source,normalized,path,parts=['body'])
        self.assertEqual(result['source']['coverage']['comments'],'未配置获取')
        self.assertFalse(result['source']['coverage']['media']['requested'])

    def test_member_security_truncation_is_not_complete(self):
        source={'id':'group','identity':'group-identity','kind':'chat','chatId':'oc_group','title':'群'}
        item={'source':source,'policy':{'parts':['messages','members']},'range':{'from':'2026-10-29T00:00:00+08:00','to':'2026-11-12T00:00:00+08:00'}}
        normalized={'source':{'title':'群','coverage':{'complete':True,'paginationComplete':True}},'blocks':[{'id':'message','createdAt':'2026-11-01T00:00:00Z'}]}
        def call(args,cwd):
            if args[:2]==['im','+chat-members-list']:return {'users':[{'member_id':'one'}],'has_more':False,'truncations':[{'limit':1}]}
            return {'name':'群'}
        with patch.object(capture,'chat',return_value=(normalized,{})),patch.object(capture,'call',side_effect=call):result=capture.collect(item)
        self.assertFalse(result['normalized']['source']['coverage']['complete'])
        self.assertFalse(result['normalized']['source']['coverage']['membersComplete'])
        self.assertTrue(result['coverageWindow']['actualComplete'])

    def test_synced_reference_fetches_only_the_named_block_and_preserves_original_xml(self):
        original='<p id="intro">正文</p><synced_reference id="embedded" src-token="other-doc" src-block-id="one-block"/>'
        calls=[]
        def run(args):
            calls.append(args)
            return {'data':{'document':{'content':original if len(calls)==1 else '<p id="one-block">嵌入内容</p>'}}}
        with patch.object(documents,'run',side_effect=run):
            result=documents.capture({'id':'document','url':'https://example.larkoffice.com/docx/One'})
        self.assertEqual(result['normalized']['original']['xml'],original)
        self.assertEqual(result['normalized']['blocks'][1]['text'],'嵌入内容')
        self.assertEqual(result['normalized']['blocks'][1]['embeddedSource']['blockId'],'one-block')
        self.assertIn('--scope',calls[1]);self.assertIn('range',calls[1])
        self.assertEqual(calls[1][-4:],['--start-block-id','one-block','--end-block-id','one-block'])
        self.assertEqual(result['source']['coverage']['unread'],{})

    def test_missing_reply_flag_uses_complete_reply_endpoint(self):
        thread={'comment_id':'comment','reply_list':{'replies':[]}}
        pages=[{'data':{'items':[thread],'has_more':False}}, {'data':{'items':[{'reply_id':'reply','content':{'elements':[]}}],'has_more':False}},
               *[{'data':{'items':[],'has_more':False}} for _ in range(3)]]
        with patch.object(supplement,'run',side_effect=pages) as run:
            threads,original,errors=supplement.comments('docx','document')
        self.assertEqual(errors,[]);self.assertEqual(len(threads[0]['reply_list']['replies']),1)
        self.assertEqual(run.call_args_list[1].args[0][:3],['drive','file.comment.replys','list'])

    def test_capture_workspace_preserves_caller_and_contains_relative_cli_downloads(self):
        previous=pathlib.Path.cwd()
        with capture.capture_workspace() as directory:
            self.assertEqual(pathlib.Path.cwd(),directory.resolve())
            target=pathlib.Path('doc-fetch-resources')/'document';target.mkdir(parents=True)
            (target/'html5_1.html').write_text('<p>原始内嵌内容</p>')
            self.assertTrue((directory/'doc-fetch-resources/document/html5_1.html').is_file())
        self.assertEqual(pathlib.Path.cwd(),previous)

    def test_html5_blocks_are_tracked_and_code_content_is_readable(self):
        result=normalize({},'<pre id="code">SELECT * FROM scope;</pre><html5-block id="embedded" data-ref="resource"/>')
        self.assertEqual(result['blocks'][0]['text'],'SELECT * FROM scope;')
        self.assertEqual(result['components'][0]['type'],'html5-block')

    def test_embedded_chart_data_is_read_without_executing_its_script(self):
        html="<h2>GMV · USD</h2><script>const DATA=[{m:'Apr',v:47.25},{m:'May',v:172.64}];throw Error('must not run')</script>"
        self.assertEqual(literal_data(html)[0]['value'],[{'m':'Apr','v':47.25},{'m':'May','v':172.64}])
        self.assertEqual(literal_data('<script>const DATA=[fetch("https://unsafe.example")];</script>'),[])
        with capture.capture_workspace() as directory:
            path=directory/'chart.html';path.write_text(html)
            resources=archive_html({'reference_map':{'html5-block':{'ref':{'path':'@chart.html'}}}},directory)
            normalized={'blocks':[],'components':[{'id':'chart','type':'html5-block','captured-asset':resources['ref']['asset']}]}
            coverage=attach_html(normalized,list(resources.values()))
            self.assertEqual(coverage,{'saved':1,'dynamic':1,'pending':0})
            self.assertEqual(normalized['blocks'][0]['renderState'],'data')
            self.assertIn('47.25',normalized['blocks'][0]['text']);self.assertNotIn('must not run',normalized['blocks'][0]['text'])

    def test_native_component_repair_keeps_unreturned_external_content_as_a_gap(self):
        original={'source':{'coverage':{'unread':{'isv':1,'iframe':1}}},'blocks':[{'id':'body','text':'原文'}],
          'components':[{'id':'clock','type':'isv'},{'id':'external','type':'iframe'}],'layout':{'blockOrder':['clock','body','external']}}
        calls=[]
        def call(args):
            calls.append(args[-1])
            return {'block':{'block_id':'clock','add_ons':{'record':'{"settingData":{"date":"2026-11-12"}}'}}} if args[-1].endswith('/clock') else {'block':{'block_id':'external','iframe':{'url':'https://outside.example'}}}
        acquire_components(original,{'nativeDocumentId':'document'},call)
        self.assertEqual(original['blocks'][0]['id'],'clock');self.assertIn('2026-11-12',original['blocks'][0]['text'])
        self.assertEqual(original['source']['coverage']['unread'],{'iframe':1});self.assertEqual(len(calls),2)
        self.assertTrue(all('/documents/document/blocks/' in path for path in calls))

    def test_note_only_and_empty_meetings_decouple_recording_and_note(self):
        note_html = (
            '<title>智能纪要：灯展筹备对齐</title>'
            '<blockquote><p>参会人：<cite type="user" user-id="ou_fixture_1" user-name="林青"></cite></p></blockquote>'
            '> 智能会议纪要由 AI 生成，可能不准确\n\n'
            '# 总结\n\n<whiteboard token="wb1"></whiteboard>\n\n'
            '📢 会议对齐了纸灯展布展路线与入口排期。\n\n- **展区安排**：先完成主展区排期。'
        )
        def call_note_only(args, cwd):
            if args[:2] == ['vc', '+detail']:
                return {'meetings': [{'meeting_id': '12345679999', 'note_id': 'note-99', 'topic': '灯展筹备对齐'}]}
            if args[:2] == ['note', '+detail']:
                return {'note': {'note_id': 'note-99', 'note_display_type': 'normal', 'note_doc_token': 'doc-note', 'verbatim_doc_token': 'doc-verb'}}
            if args[:2] == ['docs', '+fetch'] and 'doc-note' in args:
                return {'document': {'content': note_html}}
            if args[:2] == ['docs', '+fetch'] and 'doc-verb' in args:
                return {'document': {'content': '林青 00:00:02\n先完成主展区排期。'}}
            raise AssertionError('unexpected ' + str(args))
        with tempfile.TemporaryDirectory() as path, patch.object(capture, 'call', side_effect=call_note_only):
            result, _ = capture.meeting({'meetingId': '12345679999', 'title': '灯展筹备对齐'}, {'parts': ['transcript', 'summary', 'recording']}, pathlib.Path(path))
        self.assertTrue(result['source']['coverage']['complete'])
        self.assertEqual(result['source']['coverage']['parts']['recording'], 'absent')
        self.assertEqual(result['source']['meetingArtifacts']['hasNote'], True)
        self.assertEqual(result['source']['meetingArtifacts']['hasRecording'], False)
        self.assertIn('纸灯展布展路线', result['derived']['summaryText'])
        self.assertNotIn('<cite', result['derived']['noteMarkdown'])
        self.assertEqual(result['people'][0]['aliases'], ['林青'])

        def call_neither(args, cwd):
            if args[:2] == ['vc', '+detail']:
                return {'meetings': [{'meeting_id': '12345678888', 'topic': '临时沟通', 'hint': 'note_id not found for this meeting; no minute file for this meeting'}]}
            raise AssertionError('unexpected ' + str(args))
        with tempfile.TemporaryDirectory() as path, patch.object(capture, 'call', side_effect=call_neither):
            empty_res, _ = capture.meeting({'meetingId': '12345678888', 'title': '临时沟通'}, {'parts': ['transcript', 'summary', 'recording']}, pathlib.Path(path))
        self.assertTrue(empty_res['source']['coverage']['complete'])
        self.assertEqual(empty_res['source']['coverage']['parts']['transcript'], 'absent')
        self.assertEqual(empty_res['source']['coverage']['parts']['summary'], 'absent')
        self.assertEqual(empty_res['source']['coverage']['parts']['recording'], 'absent')

if __name__=='__main__':unittest.main()
