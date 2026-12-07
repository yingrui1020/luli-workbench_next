import pathlib
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]/'scripts'/'collectors'))
import check_registered_source as probe
import document_metadata


class FullCheckProbeTest(unittest.TestCase):
    def test_reference_observation_reads_only_the_pinned_host_graph(self):
        host = {'url': 'https://example.larkoffice.com/docx/Host', 'identity': 'registered'}
        def cli(args, cwd):
            if args[0] == 'api':
                self.assertTrue(args[-1].endswith('/documents/Host'))
                return {'data': {'document': {'revision_id': 8}}}
            return {'data': {'metas': [{'doc_token': 'Host', 'doc_type':'docx', 'title': '当前正文'}]}}
        graph = {'revision': 8, 'blocks': [{'block_id': 'a', 'text': {}}, {
            'block_id': 'link', 'reference_synced': {'source_document_id': 'Other', 'source_block_id': 'Part'}}]}
        with patch.object(document_metadata, 'cli_result', side_effect=cli), \
             patch('native_docx.current_graph', return_value=graph) as read:
            result = document_metadata.check(host, include_references=True)
            self.assertEqual(result['references'], [{'componentId':'link','documentId':'Other','blockId':'Part'}])
            self.assertEqual(read.call_count, 1)
            self.assertEqual(read.call_args.args[0], 'Host')
            self.assertNotIn('root_id', read.call_args.kwargs)
            graph['revision'] = 9
            with self.assertRaisesRegex(RuntimeError, '修订号已变化'):
                document_metadata.check(host, include_references=True)

    def test_document_standard_does_not_request_components_deep_returns_metadata_only(self):
        source = {'identity': 'doc', 'url': 'https://example.larkoffice.com/wiki/fixture'}
        meta = {'nativeKind': 'docx', 'nativeToken': 'document', 'revision': 12,
                'modifiedAt': '2026-11-23T00:00:00Z'}
        graph = {'revision': 12, 'blocks': [
            {'block_type': 23, 'file': {'token': 'attachment'}},
            {'block_type': 27, 'image': {'token': 'image'}},
        ]}
        threads = [{'reply_list': {'replies': [{'extra': {'image_list': ['comment-image']}}]}}]
        parts = {'body', 'attachments', 'images', 'comments'}
        with patch.object(probe, 'document_metadata', side_effect=lambda *a, **k: dict(meta)) as metadata, \
             patch.object(probe, 'current_graph', return_value=graph) as blocks, \
             patch.object(probe, 'comments', return_value=(threads, [], [])) as comments:
            self.assertEqual(probe.document(source, parts, 'standard', None), meta)
            metadata.assert_called_once_with(source, verify_modified=True)
            blocks.assert_not_called()
            comments.assert_not_called()
            result = probe.document(source, parts, 'deep', None)
            self.assertEqual(result['comments'], {'count': 1, 'replies': 1})
            self.assertEqual(result['attachments'], [
                {'id': 'attachment', 'part': 'attachments'},
                {'id': 'image', 'part': 'images'},
                {'id': 'comment-image', 'part': 'images'},
            ])

    def test_deep_document_rejects_mixed_revision_and_unavailable_inventory(self):
        meta = {'nativeKind': 'docx', 'nativeToken': 'document', 'revision': 12,
                'modifiedAt': '2026-11-23T00:00:00Z'}
        with patch.object(probe, 'document_metadata', return_value=dict(meta)), \
             patch.object(probe, 'current_graph', return_value={'revision': 13}):
            with self.assertRaisesRegex(RuntimeError, '发生变化'):
                probe.document({}, {'images'}, 'deep', None)
        with patch.object(probe, 'document_metadata', return_value={**meta, 'nativeKind': 'sheet'}):
            incomplete = probe.document({}, {'images'}, 'deep', None)
            self.assertIn('完整核对', incomplete['inventoryUnavailable'])
            self.assertNotIn('attachments', incomplete)

    def test_chat_checks_ids_times_and_presence_of_files_without_downloading(self):
        window = {'from': '2026-11-23T00:00:00Z', 'to': '2026-11-24T00:00:00Z'}
        replies = [{'message_id': 'reply', 'create_time': '2026-11-23T02:00:00Z',
                    'msg_type': 'post', 'content': {'image_key': 'image'}}]
        rows = [{'message_id': 'root', 'create_time': window['from'], 'thread_id': 'thread'},
                {'message_id': 'end', 'create_time': window['to']}]
        with patch.object(probe, 'message_args', return_value=(['read', '--download-resources'], True)), \
             patch.object(probe, 'pages', return_value=(replies, [])) as pages, \
             patch.object(probe, 'raw_chat_pages', return_value=(rows, [])), \
             patch.object(probe, 'raw_chat_message', return_value=replies[0]):
            result = probe.chat({'chatId': 'oc_fixture'}, window, pathlib.Path.cwd())
            self.assertEqual([row['id'] for row in result['messages']], ['root', 'reply'])
            self.assertEqual([row['hasAttachment'] for row in result['messages']], [False, True])
            self.assertTrue(result['complete'])
            for call in pages.call_args_list:
                self.assertEqual(call.args[0], ['read', '--no-reactions'])

    def test_meeting_does_not_request_recording_when_disabled_and_leaves_unknown_explicit(self):
        requests = []

        def read(args):
            requests.append(args)
            if args[-1].endswith('/artifacts'):
                return {'transcript': '会议发言', 'summary': ''}
            return {}

        result = probe.meeting({'minuteToken': 'fixture'}, {'transcript', 'summary'}, read)
        self.assertEqual(result['artifacts'], {'transcript': True, 'summary': False})
        self.assertEqual(len(requests), 1)
        self.assertTrue(requests[0][-1].endswith('/artifacts'))
        result = probe.meeting({'minuteToken': 'fixture'}, {'recording'}, read)
        self.assertEqual(result['artifacts'], {})
        self.assertTrue(requests[-1][-1].endswith('/media'))

    def test_recording_only_reads_media_metadata_and_does_not_expose_download_url(self):
        requests = []

        def read(args):
            requests.append(args)
            if args[:3] == ['vc', 'meeting', 'get']:
                return {'meeting': {'id': '123'}}
            if args[-1].endswith('/recording'):
                return {'recording': {'url': 'https://example.larkoffice.com/minutes/fixture'}}
            return {'download_url': 'https://example.larkoffice.com/media?fixture=private'}

        result = probe.meeting({'meetingId': '123'}, {'recording'}, read)
        self.assertEqual(result, {'artifacts': {'recording': True}})
        self.assertEqual(requests[-1], ['api', 'GET', '/open-apis/minutes/v1/minutes/fixture/media'])


if __name__ == '__main__':
    unittest.main()
