import pathlib,sys,unittest,json,re
from unittest.mock import patch
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/'scripts'/'collectors'))
from capture_source import capture, read_sheet, slide_content
from supplement_source import comments
class Capture(unittest.TestCase):
 def test_wiki_slides_preserve_version_page_and_original_evidence(self):
  xml = """<presentation xmlns="https://www.larkoffice.com/sml/2.0"><title>原题</title>
    <slide id="a"><data><group><shape id="s"><content><p><span>条件</span><br/>甲</p></content></shape>
    <img id="logo" src="image1"/><chart id="pending"/></group></data></slide>
    <slide id="b"><data><table id="t"><tr><td><content><p>资源</p></content></td>
    <td><content><p>金额</p></content></td></tr></table></data><note><content><p>备注</p></content></note></slide></presentation>"""
  presentation = {'presentation_id': 'original', 'revision_id': 4, 'content': xml}
  def fake(args):
   if args[:2] == ['wiki', '+node-get']:
    return {'data': {'obj_type': 'slides', 'obj_token': 'original'}}
   self.assertEqual(args[:3], ['slides', 'xml_presentations', 'get'])
   self.assertEqual(json.loads(args[-1]), {'xml_presentation_id': 'original', 'revision_id': -1})
   return {'data': {'xml_presentation': presentation}}
  with patch('capture_source.run', side_effect=fake):
   result = capture({'url': 'https://test.larkoffice.com/wiki/wikiid'})['normalized']
  self.assertEqual(result['original']['slidePresentation'], presentation)
  self.assertEqual((result['source']['title'], result['source']['revision']), ('原题', 4))
  blocks = {row['id']: row for row in result['blocks']}
  self.assertEqual(blocks['slide-a-s']['text'], '条件\n甲')
  self.assertEqual(blocks['slide-b-t-r1']['text'], '资源 | 金额')
  self.assertEqual(blocks['slide-b-note']['heading'], '第 2 页 / 演讲备注')
  self.assertEqual(result['components'][0]['token'], 'image1')
  self.assertEqual(result['source']['coverage']['unread'], {'img': 1, 'slide_chart': 1})
  with self.assertRaises(RuntimeError): slide_content(presentation, 'other')
 def test_full_sheet_crosses_old_row_and_column_limits(self):
  requests=[]
  def fake(args):
   window=args[args.index('--range')+1];requests.append(window);m=re.fullmatch(r'([A-Z]+)(\d+):([A-Z]+)(\d+)',window);r1,r2=int(m[2]),int(m[4])
   if r1==1 and r2>100:return {'data':{'has_more':True}}
   return {'data':{'annotated_csv':f'[row={r2}] data at {window}\n','col_indices':[m[1]],'has_more':False}}
  with patch('capture_source.run',side_effect=fake):blocks,pages=read_sheet('book','sheet',{'row_count':1001,'column_count':101,'sheet_name':'表格'})
  self.assertTrue(any(b['row']==1001 and b['columnStart']==101 for b in blocks))
  self.assertEqual(len({b['id'] for b in blocks}),len(blocks));self.assertTrue(any('A1:CV100'==r for r in requests))
  self.assertTrue(all(p['manifest']['has_more'] is False for p in pages))
 def test_solved_comments_and_paginated_replies_are_retained(self):
  def fake(args):
   p=json.loads(args[-1])
   if args[1]=='file.comment.replys':return {'data':{'items':[{'reply_id':'r1','content':{'elements':[{'type':'text_run','text_run':{'text':'仍需保留'}}]}}],'has_more':False}}
   return {'data':{'items':[{'comment_id':'resolved','is_solved':True,'has_more':True}] if p['is_solved'] else [],'has_more':False}}
  with patch('supplement_source.run',side_effect=fake):threads,pages,errors=comments('docx','token')
  self.assertEqual(errors,[]);self.assertTrue(threads[0]['is_solved']);self.assertEqual(threads[0]['reply_list']['replies'][0]['text'],'仍需保留')
if __name__=='__main__':unittest.main()
