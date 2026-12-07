import pathlib,sys,unittest
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/'scripts'/'collectors'))
from supplement_source import comment_block,reply_text,comments,media_one
from collect_archive import CliReadError
import tempfile
from capture_source import ReadError
from unittest.mock import patch
from parse_sources import normalize
class Supplements(unittest.TestCase):
 def test_comment_quote_is_not_an_exact_location(self):
  self.assertIsNone(comment_block({'quote':'重复内容','relation':None}))
  self.assertIsNone(comment_block({'relation':{'content_deleted':True,'relation':'{}'}}))
  self.assertEqual(comment_block({'relation':{'relation':'{"doc":{"positionInfo":{"blockID":"block1"}}}'}}),'block1')
 def test_null_comment_page_is_an_empty_success(self):
  with patch('supplement_source.run',return_value={'data':{'items':None,'has_more':False}}):
   threads,raw,errors=comments('docx','token')
   self.assertEqual(threads,[]);self.assertEqual(errors,[]);self.assertEqual(len(raw),4)
 def test_rate_limited_comment_page_retries_with_the_same_parameters(self):
  page={'data':{'items':None,'has_more':False}}
  limited=ReadError({'code':99991400,'subtype':'rate_limit'},1)
  with patch('supplement_source.run',side_effect=[limited,page,page,page,page]) as run,patch('supplement_source.time.sleep') as sleep:
   _,raw,errors=comments('sheet','token')
   self.assertEqual(errors,[]);self.assertEqual(len(raw),4)
   self.assertEqual(run.call_args_list[0],run.call_args_list[1])
   sleep.assert_called_once_with(2)
 def test_permission_denied_does_not_trigger_rate_limit_retry(self):
  denied=ReadError({'code':1770032,'subtype':'permission_denied'},1)
  with patch('supplement_source.run',side_effect=denied) as run,patch('supplement_source.time.sleep') as sleep:
   _,_,errors=comments('docx','token')
   self.assertEqual(len(errors),4);self.assertEqual(run.call_count,4)
   sleep.assert_not_called()
 def test_reply_preserves_text_and_mentions(self):
  self.assertEqual(reply_text({'content':{'elements':[{'type':'text_run','text_run':{'text':'请确认 '}},{'type':'person','person':{'name':'小王'}}]}}),'请确认 @小王')
 def test_images_inside_tables_are_not_lost(self):
  d=normalize({},'<table id="t"><tr><td><img id="i" src="token"/></td></tr></table>')
  self.assertEqual(d['components'][0]['id'],'i')
 def test_failed_preview_can_use_the_same_original_but_permissions_are_respected(self):
  calls=[]
  def read(args,cwd,timeout):
   calls.append(args[1])
   if args[1]=='+media-preview':raise CliReadError({'code':504,'subtype':'server_error'})
   path=pathlib.Path(cwd)/'original.png';path.write_bytes(b'\x89PNG\r\n\x1a\nfixture')
   return {'data':{'saved_path':str(path),'content_type':'image/png'}}
  item={'id':'picture','type':'image','token':'fixture'}
  with tempfile.TemporaryDirectory() as directory,patch('collect_archive.cli_result',side_effect=read):
   result=media_one(item,pathlib.Path(directory))
   self.assertTrue((pathlib.Path(directory)/result['asset']).is_file())
   self.assertEqual(calls,['+media-preview','+media-download'])
  with tempfile.TemporaryDirectory() as directory,patch('collect_archive.cli_result',side_effect=CliReadError({'code':403})) as denied:
   self.assertNotIn('asset',media_one(item,pathlib.Path(directory)))
   self.assertEqual(denied.call_count,1)
if __name__=='__main__':unittest.main()
