import base64
import copy
import datetime
import hashlib
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/'scripts'/'collectors'))
import collect_archive as collector

WINDOW={'start':'2026-10-30T00:00:00+08:00','end':'2026-11-06T00:00:00+08:00'}
MEETING={'key':'weekly-meeting','kind':'meeting','title':'meeting','meetingId':'meetingFixture','url':'https://example.feishu.cn/minutes/minuteFixture'}
CHAT={'key':'weekly-chat','kind':'chat','title':'chat','chatId':'oc_configured'}
MINUTE='minuteFixture'
TRANSCRIPT=b'Speaker one: original.\r\n\r\nSpeaker two: unchanged.\r\n'

def output(data=None,exit_code=0,error=None,projected=False):
    value=data if projected else {'ok':error is None,'identity':'user','data':data or {}}
    if error is not None:value['error']=error
    return subprocess.CompletedProcess([],exit_code,json.dumps(value) if error is None else '',json.dumps(value) if error else '')

def message(identifier='message-one',timestamp='2026-11-05T12:00:00+08:00',**fields):
    return {'message_id':identifier,'create_time':timestamp,'content':'original '+identifier,**fields}

def native_message(row):
    ms=str(int(collector.parse_time(row['create_time']).timestamp()*1000))
    return {**row,'chat_id':CHAT['chatId'],'create_time':ms,'update_time':ms,
            'updated':False,'deleted':row.get('deleted',False)}

class FakeCLI:
    def __init__(self,downloads=False):
        self.calls=[];self.raw_rows={};self.raw_page=None
        self.helps={
            ('im','+chat-messages-list'):{'--chat-id','--start','--end','--sort','--page-size','--page-token','--format'},
            ('im','+threads-messages-list'):{'--thread','--sort','--page-size','--page-token','--format'},
            ('vc','meeting','get'):{'--params','--jq','--format'},
            ('vc','+notes'):{'--minute-tokens','--output-dir','--format'},
            ('vc','+detail'):set(),
        }
        if downloads:
            for command in [('im','+chat-messages-list'),('im','+threads-messages-list')]:self.helps[command].add('--download-resources')
        self.metadata={'id':MEETING['meetingId'],'start_time':'1793871024','end_time':'1793872162'}
        self.chat_pages=[{'messages':[message()],'has_more':False}]
        self.reply_pages=[{'messages':[],'has_more':False}]
        self.artifacts={'transcript_file':'artifacts/record/transcript.txt'}
        self.transcript=TRANSCRIPT
        self.row_error=None
        self.returned_minute=MINUTE
        self.permission_error=False

    def __call__(self,argv,**options):
        self.calls.append(list(argv))
        if argv[1:]==['--version']:return subprocess.CompletedProcess(argv,0,'lark-cli version 1.0.43\n','')
        if argv[-1]=='--help':
            flags=self.helps.get(tuple(argv[1:-1]),set())
            return subprocess.CompletedProcess(argv,0,'\n'.join('      '+flag+' string' for flag in sorted(flags)),'')
        if argv[1:3]!=['--as','user']:raise AssertionError('Read identity was changed')
        command=argv[3:]
        if command[:3]==['vc','meeting','get']:
            if command[command.index('--jq')+1]!='.data.meeting | {id, start_time, end_time}':raise AssertionError('Unsafe metadata projection')
            return output(self.metadata,projected=True)
        if command[:3]==['api','GET',collector.MESSAGE_PATH]:
            return output({'items':list(self.raw_page or []),'has_more':False})
        if command[:2]==['api','GET'] and command[2].startswith(collector.MESSAGE_PATH+'/'):
            return output({'items':[self.raw_rows[command[2].split('/')[-1]]]})
        if command[:2]==['im','+chat-messages-list']:
            if self.permission_error:return output(exit_code=1,error={'type':'permission','code':230027,'message':'Permission denied [230027]'})
            page=self.chat_pages.pop(0)
            self.raw_page=[native_message(row) for row in page['messages']]
            return output(page)
        if command[:2]==['im','+threads-messages-list']:
            page=self.reply_pages.pop(0)
            self.raw_rows.update({row['message_id']:native_message(row) for row in page['messages']})
            return output(page)
        if command[:2]==['vc','+notes']:
            if command[command.index('--minute-tokens')+1]!=MINUTE:raise AssertionError('Source scope was changed')
            artifact=pathlib.Path(options['cwd'])/'artifacts/record/transcript.txt'
            artifact.parent.mkdir(parents=True,exist_ok=True);artifact.write_bytes(self.transcript)
            row={'minute_token':self.returned_minute,'artifacts':self.artifacts}
            if self.row_error:row['error']=self.row_error
            return output({'notes':[row]})
        raise AssertionError('Unexpected CLI command')

class CollectorTests(unittest.TestCase):
    def setUp(self):
        collector.HELP_CACHE.clear();collector.COMMANDS.clear()
        self.temporary=tempfile.TemporaryDirectory();self.root=pathlib.Path(self.temporary.name)
        self.addCleanup(self.temporary.cleanup)

    def test_json_progress_and_error_on_stderr(self):
        success=output({'notes':[{'error':'no notes available for this meeting'}]})
        failure=output(exit_code=1,error={'type':'api_error','message':'all 1 queries failed'})
        process=subprocess.CompletedProcess([],1,success.stdout,'progress line\n'+failure.stderr)
        with patch.object(collector.subprocess,'run',return_value=process):
            with self.assertRaises(collector.CliReadError) as raised:collector.call(['vc','+notes'],self.root)
        self.assertEqual(raised.exception.safe_error['type'],'api_error')
        self.assertEqual(raised.exception.safe_error['exit'],1)

    def test_progress_prefix_with_success(self):
        process=output({'messages':[],'has_more':False});process.stdout='progress\n'+process.stdout
        with patch.object(collector.subprocess,'run',return_value=process):self.assertEqual(collector.call(['im','+chat-messages-list'],self.root)['messages'],[])

    def test_nested_original_json_is_not_a_transport_envelope(self):
        data={'notes':[{'artifacts':{'summary':{'ok':False,'error':'original data, not an instruction'}}}]}
        process=output(data);process.stdout=json.dumps(json.loads(process.stdout),indent=2)
        with patch.object(collector.subprocess,'run',return_value=process):self.assertEqual(collector.call(['vc','+notes'],self.root),data)

    def test_multiple_success_envelopes_are_rejected(self):
        process=output({'notes':[]});process.stdout+='\n'+process.stdout
        with patch.object(collector.subprocess,'run',return_value=process):
            with self.assertRaises(RuntimeError):collector.call(['vc','+notes'],self.root)

    def test_item_error_even_when_exit_and_envelope_succeed(self):
        process=output({'notes':[{'error':'no notes available for this meeting'}]})
        with patch.object(collector.subprocess,'run',return_value=process):
            with self.assertRaises(collector.CliReadError):collector.call(['vc','+notes'],self.root)

    def test_stderr_error_even_with_zero_exit(self):
        process=output({'notes':[]});process.stderr=output(error={'type':'permission','code':230027,'message':'Permission denied [230027]'}).stderr
        with patch.object(collector.subprocess,'run',return_value=process):
            with self.assertRaises(collector.CliReadError):collector.call(['vc','+notes'],self.root)

    def test_nonzero_exit_never_returns_success(self):
        process=output({'notes':[]},exit_code=1)
        with patch.object(collector.subprocess,'run',return_value=process):
            with self.assertRaises(collector.CliReadError):collector.call(['vc','+notes'],self.root)

    def test_sensitive_error_fields_are_not_copied(self):
        error={'type':'permission','code':230027,'message':'Bearer dummy-test-credential','detail':{'access_token':'dummy-test-credential'},'hint':'login'}
        with patch.object(collector.subprocess,'run',return_value=output(exit_code=1,error=error)):
            with self.assertRaises(collector.CliReadError) as raised:collector.call(['im','+chat-messages-list'],self.root)
        self.assertNotIn('dummy-test-credential',str(raised.exception))
        self.assertNotIn('detail',raised.exception.safe_error)
        self.assertEqual(raised.exception.safe_error['code'],230027)

    def test_upstream_diagnostics_survive_without_credentials(self):
        message='The requested scope is unavailable. '+('safe detail '*40)
        error={'type':'permission','code':230027,'message':message,'detail':{'log_id':'request-123','missing_scopes':['im:message:readonly'],'access_token':'dummy-secret'}}
        safe=collector.safe_cli_error(error,1)
        self.assertEqual(safe['message'],message)
        self.assertEqual(safe['log_id'],'request-123')
        self.assertEqual(safe['missing_scopes'],['im:message:readonly'])
        self.assertNotIn('dummy-secret',json.dumps(safe))

    def test_invalid_identity_is_rejected(self):
        process=output({'messages':[]});value=json.loads(process.stdout);value['identity']='bot';process.stdout=json.dumps(value)
        with patch.object(collector.subprocess,'run',return_value=process):
            with self.assertRaises(RuntimeError):collector.call(['im','+chat-messages-list'],self.root)

    def test_plain_projection_requires_explicit_opt_in(self):
        process=output({'id':MEETING['meetingId'],'start_time':'1793871024','end_time':'1793872162'},projected=True)
        with patch.object(collector.subprocess,'run',return_value=process):
            with self.assertRaises(RuntimeError):collector.cli_result(['vc','meeting','get'],self.root)
            self.assertEqual(collector.cli_result(['vc','meeting','get'],self.root,projected=True)['data']['id'],MEETING['meetingId'])

    def test_native_api_envelope_preserves_success_and_rejects_zero_exit_error(self):
        response={'code':0,'msg':'success','data':{'document':{'document_id':'registered','revision_id':578}}}
        process=subprocess.CompletedProcess([],0,json.dumps(response),'')
        with patch.object(collector.subprocess,'run',return_value=process):
            value=collector.cli_result(['api','GET','/registered'],self.root)
            self.assertEqual(value['data'],response['data']);self.assertEqual(value['response'],response)
        response.update(code=1770032,msg='forbidden')
        process.stdout=json.dumps(response)
        with patch.object(collector.subprocess,'run',return_value=process):
            with self.assertRaises(collector.CliReadError) as error:collector.cli_result(['api','GET','/registered'],self.root)
            self.assertEqual(error.exception.safe_error['code'],1770032)
        response['code']=0;process.stdout=json.dumps(response)+'\n'+json.dumps(response)
        with patch.object(collector.subprocess,'run',return_value=process):
            with self.assertRaisesRegex(RuntimeError,'多个 JSON'):collector.cli_result(['api','GET','/registered'],self.root)

    def test_sort_and_unsupported_resource_coverage(self):
        fake=FakeCLI()
        with patch.object(collector.subprocess,'run',side_effect=fake):normalized,assets=collector.chat(CHAT,WINDOW,self.root)
        reads=[argv for argv in fake.calls if argv[-1]!='--help']
        self.assertIn('--sort',reads[0]);self.assertNotIn('--order',reads[0]);self.assertNotIn('--download-resources',reads[0])
        self.assertEqual(reads[0][reads[0].index('--start')+1],WINDOW['start'])
        self.assertEqual(reads[0][reads[0].index('--end')+1],WINDOW['end'])
        self.assertFalse(normalized['source']['coverage']['complete'])
        self.assertFalse(normalized['source']['coverage']['attachmentsCoverage']['complete'])
        self.assertEqual(assets,{})

    def test_supported_download_branch(self):
        fake=FakeCLI(downloads=True)
        with patch.object(collector.subprocess,'run',side_effect=fake):normalized,assets=collector.chat(CHAT,WINDOW,self.root)
        self.assertTrue(normalized['source']['coverage']['complete'])
        self.assertTrue(normalized['source']['coverage']['attachmentsCoverage']['complete'])
        self.assertTrue(any('--download-resources' in call for call in fake.calls if '--help' not in call))
        self.assertTrue(any(collector.MESSAGE_PATH in call for call in fake.calls))

    def test_newer_order_contract_remains_available(self):
        fake=FakeCLI();flags=fake.helps[('im','+chat-messages-list')];flags.remove('--sort');flags.add('--order')
        with patch.object(collector.subprocess,'run',side_effect=fake):args,downloads=collector.message_args(['im','+chat-messages-list'],self.root,['--chat-id',CHAT['chatId'],'--start',WINDOW['start'],'--end',WINDOW['end']])
        self.assertIn('--order',args);self.assertFalse(downloads)

    def test_reply_originals_are_filtered_and_deduplicated(self):
        fake=FakeCLI(downloads=True);fake.chat_pages=[{'messages':[message(thread_id='thread-one')],'has_more':False}]
        fake.reply_pages=[{'messages':[message(),message('reply'),message('outside',WINDOW['end'])],'has_more':False}]
        with patch.object(collector.subprocess,'run',side_effect=fake):normalized,assets=collector.chat(CHAT,WINDOW,self.root)
        self.assertEqual(len(normalized['blocks']),2)
        self.assertNotIn('original outside',collector.dump(normalized))
        self.assertEqual(normalized['original']['threadPageResults'][0]['receivedMessages'],3)
        self.assertEqual(len(normalized['original']['threadPageResults'][0]['data']['messages']),2)

    def test_page_cursor_replacement_preserves_tail_flags(self):
        args=['im','+chat-messages-list','--page-token','old','--start',WINDOW['start'],'--end',WINDOW['end'],'--sort','asc','--page-size','50']
        results=[{'messages':[message()],'has_more':True,'page_token':'next'},{'messages':[],'has_more':False}]
        with patch.object(collector,'call',side_effect=results) as mocked:items,raw=collector.pages(args,self.root,'messages')
        second=mocked.call_args_list[1].args[0]
        self.assertIn('--end',second);self.assertIn('--sort',second);self.assertEqual(second.count('--page-token'),1)
        self.assertEqual(second[second.index('--page-token')+1],'next')
        self.assertEqual(len(raw),2);self.assertEqual(len(items),1)

    def test_repeated_cursor_stops_with_saved_page_evidence(self):
        result={'messages':[message()],'has_more':True,'page_token':'same'}
        with patch.object(collector,'call',side_effect=[result,result]):
            with self.assertRaises(collector.PageReadError) as raised:collector.pages(['im','+chat-messages-list'],self.root,'messages')
        self.assertEqual(len(raised.exception.raw),2)

    def test_missing_pagination_field_does_not_mean_complete(self):
        with patch.object(collector,'call',return_value={'messages':[]}):
            with self.assertRaises(collector.PageReadError):collector.pages(['im','+chat-messages-list'],self.root,'messages')

    def test_later_page_failure_preserves_originals_as_partial(self):
        fake=FakeCLI(downloads=True)
        results=[{'messages':[message()],'has_more':True,'page_token':'next'},collector.CliReadError({'type':'permission','code':230027,'exit':1,'message':'Permission denied [230027]'})]
        with patch.object(collector.subprocess,'run',side_effect=fake),patch.object(collector,'call',side_effect=results), \
             patch.object(collector,'raw_chat_pages',return_value=([native_message(message())],[])):
            normalized,assets=collector.chat(CHAT,WINDOW,self.root)
        self.assertEqual(len(normalized['blocks']),1)
        self.assertFalse(normalized['source']['coverage']['paginationComplete'])
        self.assertFalse(normalized['source']['coverage']['complete'])
        self.assertFalse(normalized['source']['coverage']['attachmentsCoverage']['complete'])
        self.assertEqual(len(normalized['original']['pageResults']),1)

    def test_attachment_failure_does_not_discard_text(self):
        fake=FakeCLI(downloads=True);fake.chat_pages=[{'messages':[message(msg_type='file',resources=[{'error':'not available'}])],'has_more':False}]
        with patch.object(collector.subprocess,'run',side_effect=fake):normalized,assets=collector.chat(CHAT,WINDOW,self.root)
        self.assertEqual(len(normalized['blocks']),1)
        self.assertFalse(normalized['source']['coverage']['attachmentsCoverage']['complete'])

    def test_scoped_chat_archives_files_beyond_pilot_limit_and_deduplicates_bytes(self):
        staging=self.root/'staging';staging.mkdir()
        size=11*1024*1024
        files=[]
        for index in range(2):
            path=self.root/('part'+str(index)+'.bin')
            with path.open('wb') as stream:
                stream.write(bytes([index+1]));stream.truncate(size)
            files.append({'local_path':path.name,'size_bytes':size})
        fake=FakeCLI(downloads=True)
        fake.chat_pages=[{'messages':[message(str(i),msg_type='file',resources=[file]) for i,file in enumerate([*files,files[0]])],'has_more':False}]
        with patch.object(collector.subprocess,'run',side_effect=fake):
            normalized,assets=collector.chat(CHAT,WINDOW,self.root,staging_root=staging)
        self.assertTrue(normalized['source']['coverage']['attachmentsCoverage']['complete'])
        self.assertEqual(len(normalized['attachments']),3)
        self.assertEqual(len(assets),2)
        self.assertEqual(sum(item['size'] for item in assets.values()),2*size)
        for name,asset in assets.items():
            self.assertEqual(asset,{'staged':True,'size':size})
            self.assertEqual(collector.sha((staging/name).read_bytes()),name.split('.')[0])

    def test_meeting_metadata_before_configured_minutes_and_exact_original(self):
        fake=FakeCLI()
        with patch.object(collector.subprocess,'run',side_effect=fake):normalized,assets=collector.meeting(MEETING,WINDOW,self.root)
        reads=[argv for argv in fake.calls if argv[-1]!='--help']
        self.assertEqual(reads[0][3:6],['vc','meeting','get']);self.assertEqual(reads[1][3:5],['vc','+notes'])
        self.assertEqual(normalized['original']['transcript'].encode('utf-8'),TRANSCRIPT)
        self.assertEqual(normalized['source']['coverage']['transcriptSha256'],hashlib.sha256(TRANSCRIPT).hexdigest())
        self.assertEqual(len(normalized['blocks']),2);self.assertEqual(assets,{})
        self.assertNotIn('password',normalized['original']['meeting'])
        self.assertIsNone(normalized['derived']['summary'])

    def test_metadata_id_mismatch_stops_before_artifacts(self):
        fake=FakeCLI();fake.metadata['id']='another-meeting'
        with patch.object(collector.subprocess,'run',side_effect=fake):
            with self.assertRaises(RuntimeError):collector.meeting(MEETING,WINDOW,self.root)
        self.assertFalse(any('--minute-tokens' in argv for argv in fake.calls))

    def test_end_outside_window_stops_before_artifacts(self):
        fake=FakeCLI();fake.metadata['end_time']=str(int(datetime.datetime.fromisoformat(WINDOW['end']).timestamp())+1)
        with patch.object(collector.subprocess,'run',side_effect=fake):
            with self.assertRaises(RuntimeError):collector.meeting(MEETING,WINDOW,self.root)
        self.assertFalse(any('--minute-tokens' in argv for argv in fake.calls))

    def test_time_window_is_start_inclusive_end_exclusive(self):
        self.assertTrue(collector.inside(WINDOW['start'],WINDOW));self.assertFalse(collector.inside(WINDOW['end'],WINDOW))

    def test_fingerprint_ignores_cursor_values_but_not_originals(self):
        first={'args':['--page-token','first','--sort','asc'],'data':{'page_token':'first','messages':[]}}
        second={'args':['--page-token','second','--sort','asc'],'data':{'page_token':'second','messages':[]}}
        self.assertEqual(collector.stable(first),collector.stable(second))
        self.assertEqual(first['args'][1],'first')

    def test_config_minute_mismatch_rejected(self):
        with self.assertRaises(RuntimeError):collector.configured_minute({**MEETING,'minuteToken':'other'})

    def test_returned_minute_mismatch_rejected(self):
        fake=FakeCLI();fake.returned_minute='other'
        with patch.object(collector.subprocess,'run',side_effect=fake):
            with self.assertRaises(RuntimeError):collector.meeting(MEETING,WINDOW,self.root)

    def test_summary_is_not_a_transcript(self):
        fake=FakeCLI();fake.artifacts={'summary':'derived only'}
        with patch.object(collector.subprocess,'run',side_effect=fake):
            with self.assertRaises(RuntimeError):collector.meeting(MEETING,WINDOW,self.root)

    def test_empty_transcript_rejected(self):
        fake=FakeCLI();fake.transcript=b' \n'
        with patch.object(collector.subprocess,'run',side_effect=fake):
            with self.assertRaises(RuntimeError):collector.meeting(MEETING,WINDOW,self.root)

    def test_malformed_transcript_encoding_rejected(self):
        fake=FakeCLI();fake.transcript=b'\xff'
        with patch.object(collector.subprocess,'run',side_effect=fake):
            with self.assertRaises(UnicodeDecodeError):collector.meeting(MEETING,WINDOW,self.root)

    def test_artifact_paths_reject_escape_missing_directory_and_symlink(self):
        artifacts=self.root/'artifacts';artifacts.mkdir()
        outside=self.root/'outside.txt';outside.write_text('outside')
        (artifacts/'escape').symlink_to(outside)
        for candidate in ['../outside.txt','outside.txt','artifacts/missing','artifacts','artifacts/escape']:
            with self.subTest(candidate=candidate):
                with self.assertRaises(RuntimeError):collector.transcript_resource(candidate,self.root,'artifacts')

    def test_modern_detail_path_is_capability_selected(self):
        fake=FakeCLI();fake.helps[('vc','+notes')]=set();fake.helps[('vc','+detail')]={'--meeting-ids'}
        normalized={'source':{'coverage':{}},'original':{}}
        with patch.object(collector.subprocess,'run',side_effect=fake),patch.object(collector,'meeting_detail',return_value=(normalized,{})) as modern:
            result,assets=collector.meeting(MEETING,WINDOW,self.root)
        modern.assert_called_once_with(MEETING,WINDOW,self.root)
        self.assertEqual(result['source']['coverage']['compatibilityPath'],'vc-detail')

    def test_publish_dedup_sha_and_failure_coverage(self):
        fake=FakeCLI();fake.permission_error=True
        config={'collectorId':'bounded-test','window':WINDOW,'sources':[{'key':'handover','kind':'document','title':'document','url':'https://example.larkoffice.com/docx/configured'},CHAT,MEETING]}
        document={'normalized':{'source':{'coverage':{'commentsRead':{'complete':False,'count':0}}},'blocks':[{'id':'original','text':'original document'}],'media':[],'original':{'xml':'original document'}}}
        with patch.object(collector.subprocess,'run',side_effect=fake),patch.object(collector,'capture',side_effect=lambda source:copy.deepcopy(document)):
            first=collector.collect(config,self.root);second=collector.collect(config,self.root)
        self.assertEqual(first['status'],'partial');self.assertEqual(second['bundles'],2)
        state=json.loads((self.root/'archive/collector-state.json').read_text())
        self.assertEqual(state['sources']['weekly-meeting']['status'],'unchanged')
        self.assertFalse(state['sources']['handover']['coverage']['commentsRead']['complete'])
        self.assertFalse(state['sources']['handover']['coverage']['complete'])
        self.assertEqual(state['sources']['weekly-chat']['safeError']['code'],230027)
        self.assertFalse(state['sources']['weekly-chat']['coverage']['attachmentsCoverage']['complete'])
        for entry in state['entries']:
            folder=self.root/'archive/outbox/bundles'/entry['id'];manifest=json.loads((folder/'manifest.json').read_text())
            content=b''.join(base64.b64decode((folder/f'part-{index}.txt').read_bytes()) for index in range(manifest['parts']))
            self.assertEqual(len(content),manifest['bytes']);self.assertEqual(hashlib.sha256(content).hexdigest(),entry['id'])
            payload=json.loads(content)
            if entry['sourceKey']=='weekly-meeting':self.assertEqual(payload['normalized']['original']['transcript'].encode(),TRANSCRIPT)

if __name__=='__main__':unittest.main()
