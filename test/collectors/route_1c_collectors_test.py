import json
import pathlib
import struct
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / 'scripts' / 'collectors'))

import capture_registered_source as registered
import capture_source as documents
import collect_archive as archive
import supplement_source as supplement
from capture_bitable import VIEW_QUERY, capture_view, display_cell
from native_docx import normalize_graph, refresh_layout
from parse_sources import expand_sheet_merges, sheet_blocks


def make_png_header(width, height):
    # Minimal valid 24-byte PNG signature + IHDR prefix sufficient for dimension extraction
    ihdr_data = struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + struct.pack('>I4s', 13, b'IHDR') + ihdr_data + b'\x00' * 16


class Route1CCollectorsTest(unittest.TestCase):
    def test_native_docx_todo_callout_indent_merges_and_in_place_layout(self):
        graph = {
            'rootId': 'doc',
            'documentId': 'doc',
            'revision': 5,
            'complete': True,
            'blocks': [
                {
                    'block_id': 'doc',
                    'block_type': 1,
                    'children': ['h1', 'todo1', 'todo2', 'b1', 'callout1', 'tbl', 'sheet1', 'file1', 'mind1', 'h2', 'p_end'],
                    'page': {'elements': [{'text_run': {'content': '纸灯展执行手册'}}]},
                },
                {
                    'block_id': 'h1',
                    'block_type': 3,
                    'heading1': {'elements': [{'text_run': {'content': '第一章 筹备清单'}}]},
                },
                {
                    'block_id': 'todo1',
                    'block_type': 17,
                    'todo': {
                        'elements': [{'text_run': {'content': '完成东门标牌打样'}}],
                        'style': {'done': True},
                    },
                },
                {
                    'block_id': 'todo2',
                    'block_type': 17,
                    'todo': {
                        'elements': [{'text_run': {'content': '确认西门志愿者排班'}}],
                        'style': {'done': False},
                    },
                },
                {
                    'block_id': 'b1',
                    'block_type': 12,
                    'children': ['b1_sub'],
                    'bullet': {'elements': [{'text_run': {'content': '主展区布置'}}]},
                },
                {
                    'block_id': 'b1_sub',
                    'block_type': 12,
                    'bullet': {'elements': [{'text_run': {'content': '灯笼悬挂高度 3.2 米'}}]},
                },
                {
                    'block_id': 'callout1',
                    'block_type': 19,
                    'children': ['callout_p'],
                    'callout': {'emoji_id': 'bulb'},
                },
                {
                    'block_id': 'callout_p',
                    'block_type': 2,
                    'text': {'elements': [{'text_run': {'content': '雨天必须启用备用通道'}}]},
                },
                {
                    'block_id': 'tbl',
                    'block_type': 31,
                    'children': ['c11', 'c12', 'c21', 'c22'],
                    'table': {
                        'cells': ['c11', 'c12', 'c21', 'c22'],
                        'property': {
                            'row_size': 2,
                            'column_size': 2,
                            'merge_info': [
                                {'row_span': 2, 'col_span': 1},
                                {'row_span': 1, 'col_span': 1},
                                {'row_span': 1, 'col_span': 1},
                                {'row_span': 1, 'col_span': 1},
                            ],
                        },
                    },
                },
                {'block_id': 'c11', 'block_type': 32, 'children': ['c11_p']},
                {'block_id': 'c11_p', 'block_type': 2, 'text': {'elements': [{'text_run': {'content': '东展区'}}]}},
                {'block_id': 'c12', 'block_type': 32, 'children': ['c12_p']},
                {'block_id': 'c12_p', 'block_type': 2, 'text': {'elements': [{'text_run': {'content': '上午场'}}]}},
                {'block_id': 'c21', 'block_type': 32, 'children': []},
                {'block_id': 'c22', 'block_type': 32, 'children': ['c22_p']},
                {'block_id': 'c22_p', 'block_type': 2, 'text': {'elements': [{'text_run': {'content': '下午场'}}]}},
                {
                    'block_id': 'sheet1',
                    'block_type': 30,
                    'sheet': {'token': 'shtBook_tab1'},
                },
                {
                    'block_id': 'file1',
                    'block_type': 23,
                    'file': {'token': 'fileTok', 'name': '动线平面图.pdf'},
                },
                {
                    'block_id': 'mind1',
                    'block_type': 29,
                },
                {
                    'block_id': 'h2',
                    'block_type': 3,
                    'heading1': {'elements': [{'text_run': {'content': '第二章 应急预案'}}]},
                },
                {
                    'block_id': 'p_end',
                    'block_type': 2,
                    'text': {'elements': [{'text_run': {'content': '现场配备应急照明。'}}]},
                },
            ],
        }

        parsed = normalize_graph({}, graph)
        by_id = {b['id']: b for b in parsed['blocks']}

        # Todo status prefixes
        self.assertEqual(by_id['todo1']['text'], '[已完成] 完成东门标牌打样')
        self.assertEqual(by_id['todo2']['text'], '[未完成] 确认西门志愿者排班')

        # Nested list indentLevel
        self.assertEqual(by_id['b1']['indentLevel'], 0)
        self.assertEqual(by_id['b1_sub']['indentLevel'], 1)

        # Callout semantics preserved without duplicating paragraph
        self.assertEqual(by_id['callout_p']['type'], 'callout')
        self.assertEqual(by_id['callout_p']['text'], '[提示框] 雨天必须启用备用通道')
        self.assertNotIn('callout1', by_id)

        # Table merge_info propagated to row 2 col 1, and cell children tagged inTableCell
        self.assertEqual(by_id['tbl-row-1']['cells'], ['东展区', '上午场'])
        self.assertEqual(by_id['tbl-row-2']['cells'], ['东展区', '下午场'])
        self.assertTrue(by_id['c11_p']['inTableCell'])

        # File & unresolved mindnote placeholders generated in-place under section 1
        self.assertEqual(by_id['placeholder-file1']['text'], '[附件: 动线平面图.pdf]')
        self.assertEqual(by_id['placeholder-file1']['heading'], '第一章 筹备清单')
        self.assertIn('思维笔记', by_id['placeholder-mind1']['text'])
        self.assertEqual(by_id['placeholder-mind1']['heading'], '第一章 筹备清单')

        # Embedded sheet rows appended later still sort in-place BEFORE h2 (Section 2) via refresh_layout
        normalized = {
            'source': {'nativeDocumentId': 'doc', 'revision': 5},
            'original': {'nativeGraph': graph, 'xml': ''},
            'blocks': parsed['blocks'] + [
                {
                    'id': 'tab1-1',
                    'type': 'sheet-row',
                    'sheet': 'tab1',
                    'row': 1,
                    'heading': '预算明细',
                    'cells': ['科目', '金额'],
                    'text': '科目 | 金额',
                }
            ],
            'components': parsed['components'],
        }
        refresh_layout(normalized)
        ordered_ids = [b['id'] for b in normalized['blocks']]
        self.assertLess(ordered_ids.index('tab1-1'), ordered_ids.index('h2'))
        sheet_row = next(b for b in normalized['blocks'] if b['id'] == 'tab1-1')
        self.assertEqual(sheet_row['sectionHeading'], '第一章 筹备清单')
        self.assertEqual(sheet_row['heading'], '第一章 筹备清单 / 预算明细')

    def test_spreadsheet_merges_propagate_across_rows_and_columns(self):
        csv_text = (
            '[row=1] 2026预算总表,,\n'
            '[row=2] 大区,城市,费用\n'
            '[row=3] 华东,上海,1000\n'
            '[row=4] ,杭州,800\n'
            '[row=5] ,苏州,600\n'
        )
        blocks = sheet_blocks(
            {'data': {'annotated_csv': csv_text, 'col_indices': ['A', 'B', 'C']}},
            {'sheet': 'sh1', 'name': '预算', 'token': 'wb1'},
            merges=[{'range': 'A1:C1'}, {'range': 'A3:A5'}],
        )
        by_row = {b['row']: b for b in blocks}
        self.assertEqual(by_row[1]['cells'], ['2026预算总表', '2026预算总表', '2026预算总表'])
        self.assertEqual(by_row[4]['cells'], ['华东', '杭州', '800'])
        self.assertEqual(by_row[5]['text'], '华东 | 苏州 | 600')
        self.assertEqual(by_row[5]['mergedFrom']['A5'], 'A3')

        # Roster mode keeps raw cells for rosterReading while populating expandedCells & text
        roster_blocks = sheet_blocks(
            {'data': {'annotated_csv': '[row=2] 保障,@甲\n[row=3] ,@乙\n', 'col_indices': ['A', 'B']}},
            {'sheet': 'sh2', 'name': '名册', 'token': 'wb1'},
        )
        expand_sheet_merges(roster_blocks, [{'start_row_index': 1, 'end_row_index': 2, 'start_column_index': 0, 'end_column_index': 0}], update_cells=False)
        self.assertEqual(roster_blocks[1]['cells'], ['', '@乙'])
        self.assertEqual(roster_blocks[1]['expandedCells'], ['保障', '@乙'])
        self.assertEqual(roster_blocks[1]['text'], '保障 | @乙')

    def test_bitable_preserves_hyperlink_urls_and_person_identities(self):
        self.assertEqual(
            display_cell({'text': '纸灯展视觉规范', 'link': 'https://example.larkoffice.com/docx/Spec'}),
            '纸灯展视觉规范 (https://example.larkoffice.com/docx/Spec)',
        )
        url = 'https://example.larkoffice.com/base/Base1?table=tblOne&view=vewVisible'
        source = {'url': url, 'bitable': {'baseToken': 'Base1', 'tableId': 'tblOne', 'viewId': 'vewVisible'}}

        def fake_call(args):
            cmd = args[1]
            if cmd == '+base-get':
                return {'base': {'base_token': 'Base1', 'name': '纸灯展台账'}}
            if cmd == '+table-get':
                return {
                    'table': {'id': 'tblOne', 'name': '任务表'},
                    'fields': [
                        {'id': 'fldStatus', 'name': '状态', 'type': 'select'},
                        {'id': 'fldOwner', 'name': '负责人', 'type': 'user'},
                        {'id': 'fldDoc', 'name': '方案链接', 'type': 'url'},
                    ],
                }
            if cmd == '+view-get':
                return {'view': {'id': 'vewVisible', 'name': '当前视图', 'type': 'grid'}}
            if cmd == '+view-get-filter':
                return {'filter': {'logic': 'and', 'conditions': []}}
            return {
                'query_context': VIEW_QUERY,
                'rev': 3,
                'timezone': 'Asia/Shanghai',
                'field_id_list': ['fldStatus', 'fldOwner', 'fldDoc'],
                'fields': ['状态', '负责人', '方案链接'],
                'field_type_list': ['select', 'user', 'url'],
                'data': [[
                    {'id': 'optOnline', 'name': '进行中'},
                    [{'id': 'ou_owner_1', 'name': '林青'}],
                    {'text': '搭建手册', 'link': 'https://example.larkoffice.com/docx/Guide'},
                ]],
                'record_id_list': ['recOne'],
                'has_more': False,
            }

        normalized = capture_view(dict(source), fake_call)['normalized']
        self.assertEqual(normalized['people'], [{'openId': 'ou_owner_1', 'aliases': ['林青']}])
        self.assertIn('https://example.larkoffice.com/docx/Guide', normalized['blocks'][0]['text'])
        self.assertEqual(normalized['blocks'][0]['personOpenIds'], ['ou_owner_1'])

    def test_comments_keep_author_time_solved_anchor_and_tiny_icons_marked_decorative(self):
        self.assertEqual(
            supplement.comment_block({'relation': None, 'extra': {'content_anchor_id': 'anchor_p1'}}),
            'anchor_p1',
        )
        formatted = supplement.format_comment_thread({
            'comment_id': 'c1',
            'is_solved': True,
            'reply_list': {
                'replies': [
                    {
                        'reply_id': 'r1',
                        'user_name': '林青',
                        'create_time': '1762000000',
                        'text': '已按新尺寸调整',
                    }
                ]
            },
        })
        self.assertIn('[已解决]', formatted)
        self.assertIn('林青', formatted)
        self.assertIn('2025-11-', formatted)
        self.assertIn('已按新尺寸调整', formatted)

        def fake_preview(args, cwd, timeout):
            path = pathlib.Path(cwd) / 'icon.png'
            path.write_bytes(make_png_header(32, 32))
            return {'data': {'saved_path': str(path), 'content_type': 'image/png'}}

        with tempfile.TemporaryDirectory() as tmp, patch('collect_archive.cli_result', side_effect=fake_preview):
            icon_media = supplement.media_one({'id': 'ico', 'type': 'image', 'token': 'tokIcon'}, pathlib.Path(tmp))
        self.assertEqual((icon_media['width'], icon_media['height']), (32, 32))
        self.assertTrue(icon_media.get('decorative'))

    def test_chat_parses_post_interactive_mentions_nested_forward_and_decorative_stickers(self):
        post_row = {
            'msg_type': 'post',
            'mentions': [{'key': '@_user_1', 'id': 'ou_1', 'name': '林青'}],
            'body': {
                'content': json.dumps({
                    'zh_cn': {
                        'title': '东入口布展通知',
                        'content': [
                            [
                                {'tag': 'text', 'text': '请 '},
                                {'tag': 'at', 'user_id': '@_user_1'},
                                {'tag': 'text', 'text': ' 查阅 '},
                                {'tag': 'a', 'text': '布展图', 'href': 'https://example.larkoffice.com/docx/Map'},
                            ]
                        ],
                    }
                })
            },
        }
        post_text = archive.message_content(post_row)
        self.assertIn('东入口布展通知', post_text)
        self.assertIn('@林青', post_text)
        self.assertIn('布展图 (https://example.larkoffice.com/docx/Map)', post_text)

        card_row = {
            'msg_type': 'interactive',
            'body': {
                'content': json.dumps({
                    'header': {'title': {'tag': 'plain_text', 'content': '巡检提醒卡片'}},
                    'elements': [
                        {'tag': 'markdown', 'content': '主通道灯光已全部点亮'},
                        {'tag': 'div', 'text': {'tag': 'lark_md', 'content': '负责人：周明'}},
                    ],
                })
            },
        }
        card_text = archive.message_content(card_row)
        self.assertIn('巡检提醒卡片', card_text)
        self.assertIn('主通道灯光已全部点亮', card_text)
        self.assertIn('负责人：周明', card_text)

        # Nested merge_forward preserves sender & create_time recursively without leaking origin chat_id
        window = {'start': '2026-10-30T00:00:00+08:00', 'end': '2026-11-06T00:00:00+08:00'}
        stamp = '1793592000000'
        items = [
            {
                'message_id': 'om_root_fwd',
                'chat_id': 'oc_current',
                'msg_type': 'merge_forward',
                'create_time': stamp,
                'update_time': stamp,
                'updated': False,
                'deleted': False,
                'body': {'content': 'Merged and Forwarded Message'},
            },
            {
                'message_id': 'om_nested_fwd',
                'upper_message_id': 'om_root_fwd',
                'chat_id': 'oc_secret_origin',
                'msg_type': 'merge_forward',
                'create_time': stamp,
                'update_time': stamp,
                'updated': False,
                'deleted': False,
                'sender': {'id': 'ou_a', 'name': '周明'},
                'body': {'content': 'Nested Forward'},
            },
            {
                'message_id': 'om_leaf',
                'upper_message_id': 'om_nested_fwd',
                'chat_id': 'oc_secret_origin',
                'msg_type': 'text',
                'create_time': stamp,
                'update_time': stamp,
                'updated': False,
                'deleted': False,
                'sender': {'id': 'ou_b', 'name': '林青'},
                'body': {'content': json.dumps({'text': '最终确定采用方形标牌'})},
            },
        ]
        with patch.object(archive, 'call', return_value={'items': items}):
            fetched = archive.raw_chat_message({'chatId': 'oc_current'}, 'om_root_fwd', window, '.')
        nested = fetched['forwardedMessages'][0]
        self.assertEqual(nested['sender']['name'], '周明')
        leaf = nested['forwardedMessages'][0]
        self.assertEqual(leaf['sender']['name'], '林青')
        self.assertEqual(leaf['create_time'], stamp)
        self.assertEqual(leaf['text'], '最终确定采用方形标牌')
        self.assertNotIn('oc_secret_origin', json.dumps(fetched, ensure_ascii=False))

        # Sticker & tiny < 72x72 attachment marked decorative
        with tempfile.TemporaryDirectory() as tmp:
            assets = {}
            saved_tiny = archive.attach(make_png_header(48, 48), 'emoji.png', assets)
            self.assertTrue(saved_tiny.get('decorative'))
            saved_large = archive.attach(make_png_header(640, 480), 'photo.png', assets)
            self.assertFalse(saved_large.get('decorative', False))

    def test_short_meeting_mm_ss_transcript_and_note_markdown_fallback_block(self):
        short_blocks = registered.transcript_blocks(
            '林青 00:05\n先核对东门标牌。\n**周明 02:15.5**\n西门同步跟进。'
        )
        self.assertEqual(len(short_blocks), 2)
        self.assertEqual(short_blocks[0]['speaker'], '林青')
        self.assertEqual(short_blocks[0]['startMs'], 5000)
        self.assertEqual(short_blocks[0]['endMs'], 135500)
        self.assertEqual(short_blocks[1]['speaker'], '周明')
        self.assertEqual(short_blocks[1]['text'], '西门同步跟进。')

        note_html = (
            '<title>智能纪要：快速对齐</title>'
            '# 结论\n\n- 确认东入口增设雨棚与指示灯牌。'
        )

        def fake_call(args, cwd):
            if args[:2] == ['vc', '+detail']:
                return {'meetings': [{'meeting_id': '12345670001', 'note_id': 'note-short', 'topic': '快速对齐', 'hint': 'no minute file'}]}
            if args[:2] == ['note', '+detail']:
                return {'note': {'note_id': 'note-short', 'note_display_type': 'normal', 'note_doc_token': 'doc-short'}}
            if args[:2] == ['docs', '+fetch']:
                return {'document': {'content': note_html}}
            raise AssertionError('unexpected ' + str(args))

        with tempfile.TemporaryDirectory() as tmp, patch.object(registered, 'call', side_effect=fake_call):
            result, _ = registered.meeting(
                {'meetingId': '12345670001', 'title': '快速对齐'},
                {'parts': ['summary']},
                pathlib.Path(tmp),
            )
        self.assertEqual(len(result['blocks']), 1)
        self.assertEqual(result['blocks'][0]['type'], 'note-summary')
        self.assertIn('[飞书智能纪要]', result['blocks'][0]['text'])
        self.assertIn('确认东入口增设雨棚与指示灯牌', result['blocks'][0]['text'])


if __name__ == '__main__':
    unittest.main()
