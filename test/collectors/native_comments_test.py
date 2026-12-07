import json
import pathlib
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/'scripts'/'collectors'))
import capture_source
import supplement_source

COMMAND=['drive','file.comments','list','--params','{"file_token":"configured","file_type":"docx"}']

def native(data,code=0,message='success',exit_code=0):
    value={'code':code,'msg':message,'data':data}
    return subprocess.CompletedProcess([],exit_code,json.dumps(value) if not exit_code else '',json.dumps(value) if exit_code else '')

def wrapped_native(data):
    original={'code':0,'msg':'success','data':data}
    return {'ok':True,'identity':'user','data':data,'original':original}

class NativeCommentTests(unittest.TestCase):
    def test_native_code_zero_preserves_actual_original(self):
        process=native({'items':[],'has_more':False,'page_token':''})
        with patch.object(capture_source.subprocess,'run',return_value=process) as mocked:result=capture_source.run(COMMAND)
        self.assertEqual(result['original'],json.loads(process.stdout))
        self.assertTrue(result['ok'])
        self.assertEqual(mocked.call_args.args[0][1:3],['--as','user'])

    def test_reply_native_contract_supported(self):
        with patch.object(capture_source.subprocess,'run',return_value=native({'items':[],'has_more':False})):
            result=capture_source.run(['drive','file.comment.replys','list','--params','{}'])
        self.assertEqual(result['original']['code'],0)

    def test_raw_api_error_is_not_success_even_when_exit_zero(self):
        with patch.object(capture_source.subprocess,'run',return_value=native({},99991672,'specific upstream failure')):
            with self.assertRaises(capture_source.ReadError) as raised:capture_source.run(COMMAND)
        self.assertEqual(raised.exception.safe_error['code'],99991672)
        self.assertEqual(raised.exception.safe_error['message'],'specific upstream failure')
        self.assertEqual(raised.exception.safe_error['exit'],0)

    def test_nonzero_exit_overrides_raw_success(self):
        with patch.object(capture_source.subprocess,'run',return_value=native({},exit_code=1)):
            with self.assertRaises(capture_source.ReadError):capture_source.run(COMMAND)

    def test_native_zero_requires_dictionary_data(self):
        for data in (None,[],False):
            with self.subTest(data=data),patch.object(capture_source.subprocess,'run',return_value=native(data)):
                with self.assertRaises(capture_source.ReadError):capture_source.run(COMMAND)

    def test_native_shape_is_not_assumed_for_shortcuts(self):
        with patch.object(capture_source.subprocess,'run',return_value=native({'document':{}})):
            with self.assertRaises(capture_source.ReadError):capture_source.run(['docs','+fetch','--doc','configured'])

    def test_new_wrapper_contract_remains_supported(self):
        value={'ok':True,'identity':'user','data':{'items':[],'has_more':False}}
        process=subprocess.CompletedProcess([],0,json.dumps(value),'')
        with patch.object(capture_source.subprocess,'run',return_value=process):self.assertEqual(capture_source.run(COMMAND),value)

    def test_wrapper_failure_cannot_be_overridden_by_code_zero(self):
        value={'ok':False,'code':0,'data':{},'error':{'type':'permission','code':230027,'message':'Permission denied [230027]'}}
        process=subprocess.CompletedProcess([],0,json.dumps(value),'')
        with patch.object(capture_source.subprocess,'run',return_value=process):
            with self.assertRaises(capture_source.ReadError):capture_source.run(COMMAND)

    def test_diagnostic_message_is_not_truncated_or_credentials_copied(self):
        message='long upstream message '+('detail '*70)
        error=capture_source.ReadError({'message':message,'type':'api_error','code':42,'log_id':'diagnostic-log','detail':{'access_token':'dummy-secret'}},1)
        self.assertEqual(error.safe_error['message'],message)
        self.assertEqual(error.safe_error['log_id'],'diagnostic-log')
        self.assertNotIn('missing_scopes',error.safe_error)
        self.assertNotIn('dummy-secret',str(error))
        protected=capture_source.ReadError({'message':'Bearer dummy-secret access_token=dummy-secret'},1)
        self.assertNotIn('dummy-secret',str(protected))

    def test_non_scalar_errors_and_invalid_scope_entries_are_not_dumped(self):
        error=capture_source.ReadError({'message':{'access_token':'dummy-secret'},'missing_scopes':['docs:document.comment:read',{'access_token':'dummy-secret'}]},1)
        self.assertNotIn('dummy-secret',str(error))
        self.assertEqual(error.safe_error['missing_scopes'],['docs:document.comment:read'])

    def test_all_four_empty_native_pages_are_valid_not_permission_failures(self):
        with patch.object(supplement_source,'run',return_value=wrapped_native({'items':[],'has_more':False,'page_token':''})) as mocked:
            threads,original,errors=supplement_source.comments('docx','configured')
        self.assertEqual(threads,[]);self.assertEqual(errors,[]);self.assertEqual(len(original),4)
        self.assertEqual(mocked.call_count,4)
        self.assertEqual({(page['params']['is_whole'],page['params']['is_solved']) for page in original},{(False,False),(True,False),(False,True),(True,True)})
        self.assertTrue(all(page['response']['code']==0 for page in original))

    def test_missing_comment_page_completion_is_not_empty_success(self):
        with patch.object(supplement_source,'run',return_value=wrapped_native({'items':[]})):
            threads,original,errors=supplement_source.comments('docx','configured')
        self.assertEqual(len(errors),4);self.assertEqual(len(original),4)

    def test_repeated_comment_cursor_stops_and_preserves_page_requests(self):
        with patch.object(supplement_source,'run',return_value=wrapped_native({'items':[],'has_more':True,'page_token':'repeat'})):
            threads,original,errors=supplement_source.comments('docx','configured')
        self.assertEqual(len(errors),4);self.assertEqual(len(original),8)
        self.assertNotIn('page_token',original[0]['params']);self.assertEqual(original[1]['params']['page_token'],'repeat')

    def test_comment_and_reply_pagination_preserves_raw_and_deduplicates(self):
        reply=lambda identifier:{'reply_id':identifier,'content':{'elements':[{'type':'text_run','text_run':{'text':'original '+identifier}}]}}
        thread={'comment_id':'comment','has_more':True,'reply_list':{'replies':[]}}
        pages=[
            wrapped_native({'items':[thread],'has_more':True,'page_token':'comment-next'}),
            wrapped_native({'items':[reply('reply-one')],'has_more':True,'page_token':'reply-next'}),
            wrapped_native({'items':[reply('reply-one'),reply('reply-two')],'has_more':False}),
            *[wrapped_native({'items':[],'has_more':False}) for index in range(4)],
        ]
        with patch.object(supplement_source,'run',side_effect=pages):threads,original,errors=supplement_source.comments('docx','configured')
        self.assertEqual(errors,[]);self.assertEqual(len(threads),1)
        self.assertEqual(len(threads[0]['reply_list']['replies']),2)
        self.assertEqual(original[2]['params']['page_token'],'reply-next')
        self.assertNotIn('text',original[2]['replyPage']['data']['items'][0])

if __name__=='__main__':unittest.main()
