import json, pathlib, sys, unittest
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/'scripts'/'collectors'))
from parse_sources import normalize,sheet_blocks,attach_roster_cells
class ParserTests(unittest.TestCase):
    def test_nested_heading_does_not_swallow_section_body(self):
        parsed=normalize({},'<h1 id="h">业务范围<p id="p">规则内容<cite type="user" user-id="ou_1" user-name="真实姓名"/></p><h2 id="h2">次级标题<p id="p2">另一个规则</p></h2></h1>')
        byid={b['id']:b for b in parsed['blocks']}
        self.assertEqual(byid['h']['text'],'业务范围')
        self.assertEqual(byid['p2']['heading'],'业务范围 / 次级标题')
        self.assertEqual(byid['p']['text'],'规则内容@真实姓名')
        self.assertEqual(parsed['people'][0]['openId'],'ou_1')
    def test_quoted_first_cells_and_embedded_newlines_keep_row_numbers(self):
        csv='[row=1] 名称,负责人员\n[row=7] "招商,配置","第一行\n第二行"\n'
        blocks=sheet_blocks({'data':{'annotated_csv':csv}},{'sheet':'abc','name':'职责','token':'book'})
        self.assertEqual(blocks[1]['row'],7)
        self.assertEqual(blocks[1]['cells'],['招商,配置','第一行\n第二行'])
    def test_image_coverage_is_preserved(self):
        parsed=normalize({},'<p id="p">正文</p><img token="image"/><whiteboard id="w"/>')
        self.assertEqual([c['type'] for c in parsed['components']],['img','whiteboard'])
    def test_display_names_belong_to_the_native_mention_in_the_same_cell(self):
        value='产品总：@First Person\nPMO：@Second Person（临时）'
        mention=lambda uid,name:{'type':'mention','mention_type':0,'mention_token':uid,'text':'@'+name}
        rich_text=[{'text':'产品总：'},mention('ou_one','甲'),{'text':'\nPMO：'},mention('ou_two','乙'),{'text':'（临时）'}]
        cell={'value':value,'rich_text':rich_text}
        rect={'range':'I19:I19','actual_range':'I19:I19','row_indices':[19],'col_indices':['I'],'cells':[[cell]]}
        block={'row':19,'colIndices':['I'],'cells':[value]}
        def attach():
            return attach_roster_cells([block],{'revision':2,'ranges':[rect]},{'revision':2},2)
        attach()
        self.assertEqual(block['cellPeople']['I19'],['ou_one','ou_two'])
        self.assertEqual(block['cellDisplayNames']['I19'],['First Person','Second Person'])
        rich_text[-1]['text']='不同的尾注'
        attach()
        self.assertEqual(block['cellDisplayNames']['I19'],[])
if __name__=='__main__':unittest.main()
