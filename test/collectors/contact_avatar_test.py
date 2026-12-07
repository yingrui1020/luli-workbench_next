import base64,io,json,pathlib,subprocess,sys,unittest
from unittest.mock import patch
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/'scripts'/'collectors'))
import contact_avatar as avatar

ACCOUNT={'provider':'feishu','tenant':'default','scope':'lark-app:cli_test','openId':'ou_one'}
PNG=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=')
USER={'open_id':'ou_one','avatar':{'avatar_240':'https://s1.feishucdn.com/avatar.png'}}

class AvatarTest(unittest.TestCase):
    def status(self):return subprocess.CompletedProcess([],0,json.dumps({'appId':'cli_test'}),'')
    def results(self):return [{'data':{'users':[{'open_id':'ou_one','localized_name':'同名人员'}]}},{'data':{'users':[USER],'has_more':False}}]
    def test_scoped_search_downloads_only_exact_account_image_without_forwarding_credentials(self):
        response=io.BytesIO(PNG);response.headers={'Content-Length':str(len(PNG))}
        with patch.object(avatar.subprocess,'run',return_value=self.status()),patch.object(avatar,'cli_result',side_effect=self.results()) as cli,patch.object(avatar.urllib.request,'build_opener') as opener:
            opener.return_value.open.return_value=response
            result=avatar.read_avatar([ACCOUNT]);self.assertEqual(result,{'mime':'image/png','data':base64.b64encode(PNG).decode()})
            self.assertEqual(cli.call_args_list[0].args[0],['contact','+search-user','--user-ids','ou_one'])
            self.assertEqual(cli.call_args_list[1].args[0][:3],['api','GET','/open-apis/search/v1/user'])
            request=opener.return_value.open.call_args.args[0];self.assertEqual(request.full_url,'https://s1.feishucdn.com/avatar.png')
            self.assertNotIn('Authorization',request.headers);self.assertNotIn('Cookie',request.headers)
    def test_other_namespaces_are_not_looked_up(self):
        for changed in ({'scope':'lark-app:cli_other'},{'tenant':'other'},{'provider':'other'},{'openId':'ou_one/../../two'}):
            with patch.object(avatar.subprocess,'run',return_value=self.status()),patch.object(avatar,'cli_result') as cli:
                with self.assertRaisesRegex(avatar.AvatarError,'读取范围'):avatar.read_avatar([{**ACCOUNT,**changed}])
                cli.assert_not_called()
    def test_large_preview_prefers_640_pixels_without_changing_thumbnail_reads(self):
        results=self.results();results[1]['data']['users']=[{**USER,'avatar':{**USER['avatar'],'avatar_640':'https://s1.feishucdn.com/large.png'}}]
        response=io.BytesIO(PNG);response.headers={}
        with patch.object(avatar.subprocess,'run',return_value=self.status()),patch.object(avatar,'cli_result',side_effect=results),patch.object(avatar.urllib.request,'build_opener') as opener:
            opener.return_value.open.return_value=response
            self.assertEqual(avatar.read_avatar([ACCOUNT],'large')['mime'],'image/png')
            self.assertEqual(opener.return_value.open.call_args.args[0].full_url,'https://s1.feishucdn.com/large.png')
        with patch.object(avatar.subprocess,'run') as cli:
            with self.assertRaisesRegex(avatar.AvatarError,'尺寸无效'):avatar.read_avatar([ACCOUNT],'invalid')
            cli.assert_not_called()
    def test_thumbnail_requests_smallest_available_image(self):
        results=self.results()
        results[1]['data']['users'][0]={**USER,'avatar':{**USER['avatar'],'avatar_72':'https://s1.feishucdn.com/small.png'}}
        with patch.object(avatar.subprocess,'run',return_value=self.status()),patch.object(avatar,'cli_result',side_effect=results),patch.object(avatar,'download_avatar') as download:
            avatar.read_avatar([ACCOUNT])
            download.assert_called_once_with('https://s1.feishucdn.com/small.png','small')
    def test_namesakes_and_unreadable_profiles_never_supply_another_users_picture(self):
        for results in ([{'data':{'users':[{'open_id':'ou_other','localized_name':'同名人员'}]}}],
            [{'data':{'users':[{'open_id':'ou_one','localized_name':'同名人员','is_cross_tenant':True}]}}],
            [self.results()[0],{'data':{'users':[{**USER,'open_id':'ou_other'}],'has_more':False}}]):
            with patch.object(avatar.subprocess,'run',return_value=self.status()),patch.object(avatar,'cli_result',side_effect=results),patch.object(avatar.urllib.request,'build_opener') as opener:
                with self.assertRaises(avatar.AvatarError):avatar.read_avatar([ACCOUNT])
                opener.assert_not_called()
    def test_exact_user_on_later_page_is_found_and_broken_pagination_is_rejected(self):
        first={'data':{'users':[{**USER,'open_id':'ou_other'}],'has_more':True,'page_token':'next'}}
        response=io.BytesIO(PNG);response.headers={}
        with patch.object(avatar.subprocess,'run',return_value=self.status()),patch.object(avatar,'cli_result',side_effect=[self.results()[0],first,self.results()[1]]) as cli,patch.object(avatar.urllib.request,'build_opener') as opener:
            opener.return_value.open.return_value=response
            self.assertEqual(avatar.read_avatar([ACCOUNT])['mime'],'image/png')
            self.assertEqual(json.loads(cli.call_args_list[2].args[0][-1])['page_token'],'next')
        with patch.object(avatar.subprocess,'run',return_value=self.status()),patch.object(avatar,'cli_result',side_effect=[self.results()[0],first,first]):
            with self.assertRaisesRegex(avatar.AvatarError,'分页'):avatar.read_avatar([ACCOUNT])
    def test_cdn_boundaries_and_redirects(self):
        self.assertEqual(avatar.avatar_url('https://s16-imfile-sg.feishucdn.com/avatar.png'),'https://s16-imfile-sg.feishucdn.com/avatar.png')
        for url in ('http://s1.feishucdn.com/a','https://s1.feishucdn.com.evil.example/a','https://evilfeishucdn.com/a','https://127.0.0.1/a','https://name:password@s1.feishucdn.com/a','https://s1.feishucdn.com:444/a','file:///tmp/a'):
            with self.assertRaises(avatar.AvatarError):avatar.avatar_url(url)
        self.assertIsNone(avatar.NoRedirect().redirect_request(None,None,302,'',{},'https://other.example/'))
    def test_non_images_and_oversized_reads_fail(self):
        for data in (b'<svg/>',b'<html>denied</html>',b'',PNG+b'x'*avatar.MAX_BYTES):
            response=io.BytesIO(data);response.headers={}
            with patch.object(avatar.subprocess,'run',return_value=self.status()),patch.object(avatar,'cli_result',side_effect=self.results()),patch.object(avatar.urllib.request,'build_opener') as opener:
                opener.return_value.open.return_value=response
                with self.assertRaises(avatar.AvatarError):avatar.read_avatar([ACCOUNT])

class ChatAvatarTest(unittest.TestCase):
    def test_registered_group_uses_exact_chat_id_and_downloads_only_picture_bytes(self):
        import chat_avatar
        response=io.BytesIO(PNG);response.headers={}
        with patch.object(chat_avatar,'cli_result',return_value={'data':{'avatar':'https://p3-lark-file.byteimg.com/avatar.jpg'}}) as cli,patch.object(avatar.urllib.request,'build_opener') as opener:
            opener.return_value.open.return_value=response
            result=chat_avatar.read_avatar({'chatId':'oc_group','tenant':'default'})
            self.assertEqual(result['mime'],'image/png')
            self.assertEqual(json.loads(cli.call_args.args[0][-1]),{'chat_id':'oc_group'})
            request=opener.return_value.open.call_args.args[0]
            self.assertNotIn('Authorization',request.headers);self.assertNotIn('Cookie',request.headers)
    def test_bad_group_or_untrusted_image_url_never_downloads(self):
        import chat_avatar
        with patch.object(chat_avatar,'cli_result') as cli:
            for source in ({'chatId':'oc_group','tenant':'other'},{'chatId':'../private','tenant':'default'}):
                with self.assertRaises(avatar.AvatarError):chat_avatar.read_avatar(source)
            cli.assert_not_called()
        for info in ({'avatar':'https://localhost/avatar.png'},{'avatar':'https://byteimg.com.evil.example/avatar.png'},{'avatar':'https://p3-lark-file.byteimg.com/avatar.png','chat_id':'oc_other'},{}):
            with patch.object(chat_avatar,'cli_result',return_value={'data':info}),patch.object(avatar.urllib.request,'build_opener') as opener:
                with self.assertRaises(avatar.AvatarError):chat_avatar.read_avatar({'chatId':'oc_group','tenant':'default'})
                opener.assert_not_called()

if __name__=='__main__':unittest.main()
