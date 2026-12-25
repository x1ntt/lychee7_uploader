from requests import Session
from urllib.parse import unquote, urljoin, urlsplit
from concurrent.futures import ThreadPoolExecutor, wait
import requests
import base64
import os
import math

class LycheeSession(Session):
    def __init__(self, base_url):
        super().__init__()
        # api v2
        self._base_url = base_url.rstrip("/")
        self._is_login = False
        self._api_version = "/api/v2/"
        self._header = {"Accept": "application/json", "Content-Type": "application/json"}

        super().request('GET', self._base_url, timeout=30)
        self._set_csrf_header()
    
    def _set_csrf_header(self):
        csrf_token = self.cookies.get("XSRF-TOKEN")
        if csrf_token is not None:
            if csrf_token != self._header.get("X-XSRF-TOKEN"):
                self._header["X-XSRF-TOKEN"] = unquote(
                    csrf_token
                )
    
    def request(self, method, url, *args, **kwargs):
        url = self._base_url + self._api_version + url
        self._set_csrf_header()

        # print (f"{method} {url}")

        if "headers" in kwargs:
            headers = self._header.copy()
            headers.update(kwargs["headers"])
        else:
            headers = self._header.copy()
        kwargs["headers"] = headers

        if "delete_headers" in kwargs:
            for del_head in kwargs["delete_headers"]:
                kwargs["headers"].pop(del_head, None)
            del kwargs["delete_headers"]

        kwargs.setdefault("timeout", 120)
        response = super().request(method, url, *args, **kwargs)
        if not response.ok and not url.endswith("Auth::login") and not (url.endswith("Maintenance::fullTree") and response.status_code == 403):
            try:
                message = response.json().get("message")
            except (ValueError, AttributeError):
                message = response.reason
            raise RuntimeError(f"{method} {url}: HTTP {response.status_code} {message}")
        return response

def safe_name(title):
    import re
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '_', title or '').rstrip(' .')
    return name if name and not os.path.isreserved(name) else "_" + name


class LycheeClient():
    """ 
    + `album_id`: The album id must be a string of 24 bytes in length. for example: `1NIXGEcGdYzLKgxxlNS8CdReX`
    + `album_path`: The album path must start with `/`. If there is only `/`, it means the root album
    """
    def __init__(self, base_url:str, verbose:bool=False, max_workers:int=5):
        """ 
            :param base_url: Lychee API address 如 `http://127.0.0.1:5000/`
            :param max_workers: Maximum number of download threads
        """
        self._sess = LycheeSession(base_url)
        self._verbose = verbose

        self._tasks_pool = ThreadPoolExecutor(max_workers=max_workers)
        self._futures = []
        self._file_name_list = set()
    
    def wait_tasks(self):
        pending, self._futures = self._futures, []
        wait(pending)
        for future in pending:
            future.result()
    
    def threadpool_shutdown(self, wait:bool=True):
        self._tasks_pool.shutdown(wait)
    
    def threadpool_get_futures(self):
        return self._futures

    def login_by_passwd(self, username:str, password:str):
        """ Log in with your account and password
        :param username: [required] username
        :param password: [required] password

        :return: `tuple`: (res:bool, reason:dict)
        """
        r = self._sess.post("Auth::login", json={
            "username": username, 
            "password": password
        })

        if r.ok:
            return True, {}
        return False, r.json()
    
    def login_by_token(self, token:str):
        """ You can get this in the settings interface of `lychee`. This interface always returns `True`
        :param token: [required] token
        """
        self._sess._header["Authorization"] = token
        return True

    def get_all_user(self):
        """ Get all users
        :return: `dict`, see `./api_demo/get_all_user.json`
        """
        return self._sess.get("UserManagement").json()
    
    def get_album(self, album:str):
        """ Get album properties and content (including detailed album information and picture information)
            :param album: [required] album_id/album_path
            :return: `dict`, see `./api_demo/get_album.json`
        """
        album_id = self.album_path2id_assert(album)
        if album_id is None:
            root = self.get_albums()
            return {"config": {"is_accessible": True}, "resource": {
                "id": None, "title": "/", "albums": root["albums"] + root["shared_albums"],
                "photos": self._pages("photos", "unsorted", "photos")}}
        head = self._sess.get("Album::head", params={"album_id": album_id}).json()
        resource = head["resource"]
        head["config"].setdefault("is_accessible", bool(resource))
        if not resource:
            raise RuntimeError(f"Album {album_id} is locked")
        resource["albums"] = (self._pages("albums", album_id, "data")
                              if resource.get("has_albums", False) else [])
        resource["photos"] = self._pages("photos", album_id, "photos")
        return head

    def _pages(self, endpoint, album_id, key):
        items = []
        page = 1
        while True:
            result = self._sess.get("Album::" + endpoint,
                                    params={"album_id": album_id, "page": page}).json()
            items.extend(result[key])
            if page >= result["last_page"]:
                return items
            page += 1

    def get_albums(self):
        """ Get all albums, smart albums and unclassified pictures in the root directory
            :return: `dict`, see `./api_demo/get_albums.json`
        """
        data = self._sess.get("Albums").json()
        seen = {a["id"] for a in data["albums"] + data["shared_albums"]}
        data["albums"][:0] = [a for a in data.get("pinned_albums", []) if a["id"] not in seen]
        return data

    def create_album(self, parent_album:str, album_name:str):
        """ create an album, and return `album_id`
            :param parent_album: [required] parent album
            :param album_name: [required] album name
            :return: `str`, album_id
        """
        album_id = self.album_path2id_assert(parent_album)
        return self._sess.post("Album", json={
            "parent_id": album_id,
            "title": album_name
        }).text

    def delete_albums(self, albums:list):
        """ delete albums
            :param albums: [required] `album` list
            :return: `int`, is http status code
        """
        id_list = []
        for album in albums:
            if album in ["/", None]:
                continue
            id_list.append(self.album_path2id_assert(album))

        if not id_list:
            raise ValueError("Cannot delete root")
        return self._sess.delete("Album", json={
            "album_ids": id_list
        }).status_code

    def search(self, album:str, terms:str):
        """ Search keywords, you can specify the album
            :param album: album, if is /, will search all albums
            :param terms: [required] Keywords
            :return: `dict`
        """
        album_id = self.album_path2id_assert(album)
        terms = base64.b64encode(terms.encode(encoding="utf-8"))
        return self._sess.get("Search", json={
            "terms": terms.decode(),
            "album_id": album_id
        }).json()
    
    def get_target_list_albums(self, album_ids:list=[]):
        """ Get the list of albums that can be moved to
            :param album_ids: album_ids, Return all albums except those in the list
            :return: `dict`, see `./api_demo/get_target_list_albums.json`
        """
        data = {}
        if len(album_ids) > 0:
            data["album_ids"] = album_ids
        return self._sess.get("Album::getTargetListAlbums", json=data).json()

    def upload_photo(self, album, upload_filename):
        """ upload to specify the album
            :param album: default is root album
            :param upload_filename: [required] file path
            :return: `dict`, eg. {'file_name': '4.jpg', 'extension': '.jpg', 'uuid_name': 'gAA7GDjP-ru1FRsm.jpg', 'stage': 'uploading', 'chunk_number': 1, 'total_chunks': 7}
        """
        album_id = self.album_path2id_assert(album)
        if album_id == None:
            album_id = "unsorted"
        chunk_size = 1024 * 1024 * 25    # 25M

        file_name = os.path.basename(upload_filename)
        file_size = os.path.getsize(upload_filename)
        chunk_count = math.ceil(file_size / chunk_size)

        uuid_name = ''
        extension = ''
        if not chunk_count:
            raise ValueError("Empty file")
        with open(upload_filename, "rb") as stream:
            for i in range(chunk_count):
                fields = dict(album_id=album_id, file_name=file_name, uuid_name=uuid_name,
                              extension=extension, chunk_number=i+1, total_chunks=chunk_count)
                result = self._sess.post("Photo", delete_headers=["Content-Type"], data=fields,
                    files={"file": ("chunk", stream.read(chunk_size), "application/octet-stream")}).json()
                uuid_name, extension = result["uuid_name"], result["extension"]
        return result

    def move_album(self, target_album:str, albums=[]):
        """ move albums
            :param target_album: target album, if is void, will copy to root album
            :param albums: [required] album_ids that need to be moved, is list
            :return: `str`
        """
        target_album_id = self.album_path2id_assert(target_album)
        album_ids = []
        for album in albums:
            album_ids.append(self.album_path2id_assert(album))
        r = self._sess.post("Album::move",
                        json={
                            "album_id": target_album_id,
                            "album_ids": album_ids
                        })
        return r.json() if len(r.text) else {}

    def _sources(self, photo_ids, from_id):
        """Lychee 7 allows one photo to belong to several albums."""
        if from_id is not None:
            return {self.album_path2id_assert(from_id) or "unsorted": photo_ids}
        matches = {pid: [] for pid in photo_ids}
        for source in ["unsorted"] + [a["id"] for a in self.get_target_list_albums()]:
            for photo in self._pages("photos", source, "photos"):
                if photo["id"] in matches:
                    matches[photo["id"]].append(source)
        groups = {}
        for pid, sources in matches.items():
            if len(sources) != 1:
                raise ValueError(f"Specify from_id for {pid}, matching albums: {sources}")
            groups.setdefault(sources[0], []).append(pid)
        return groups

    def move_photo(self, target_album, photo_ids=(), from_id=None):
        target = self.album_path2id_assert(target_album)
        for source, ids in self._sources(photo_ids, from_id).items():
            self._sess.post("Photo::move", json={
                "album_id": target, "from_id": None if source == "unsorted" else source,
                "photo_ids": ids})
        return {}

    def copy_photo(self, target_album:str, photo_ids=[]):
        """ move photos
            :param target_album: target album, if is void, will copy to root album
            :param photos: [required] photo_ids that need to be moved, is list
            :return: `str`
        """
        target_album_id = self.album_path2id_assert(target_album)
        r = self._sess.post("Photo::copy",
            json={
                "album_id": target_album_id,
                "photo_ids": photo_ids
            })
        return r.json() if len(r.text) else {}
    
    def star_photo(self, photo_ids:list, is_star:bool):
        """ Set the is-starred attribute of the given photos
            :param photos: [required] photo_ids that need to be star, is list
            :param is_star: [required] star or not
            :return: `str`
        """
        r = self._sess.post("Photo::highlight",
            json={
                "is_highlighted": is_star,
                "photo_ids": photo_ids
            })
        return r.json() if len(r.text) else {}
    
    def rename_photo(self, photo_id:str, title:str):
        """ Rename a photo
            :param photo_id: [required] photo_id
            :param title: [required] new name
            :return: `str`
        """
        r = self._sess.patch("Photo::rename",
            json={
                "photo_id": photo_id,
                "title": title
            })
        return r.json() if len(r.text) else {}
    
    def delete_photo(self, photo_ids=(), from_id=None):
        for source, ids in self._sources(photo_ids, from_id).items():
            self._sess.delete("Photo", json={"from_id": source, "photo_ids": ids})
        return {}

    def get_full_tree(self):
        """ Get the complete album tree structure, only the root user can access it
            :return: `dict`, see `./api_demo/get_full_tree.json`
        """
        r = self._sess.get("Maintenance::fullTree")
        if r.status_code == 403:
            return {"message": "Insufficient privileges"}
        return r.json()

    def download_photo(self, url:str, save_full_name:str):
        """ download an photo to specify path
            :param url: [required] photo url
            :param save_full_name: [required] photo name, If there is no extension, it will be automatically appended to ensure that it can be opened as a picture
        """

        url = urljoin(self._sess._base_url + "/", url)
        save_full_name = self._with_extension(save_full_name, url)
        headers, cookies = {}, None
        if urlsplit(url)[:2] == urlsplit(self._sess._base_url)[:2]:
            headers = self._sess._header
            cookies = self._sess.cookies
        with requests.get(url, headers=headers, cookies=cookies, stream=True, timeout=120) as response:
            response.raise_for_status()
            with open(save_full_name, "wb") as stream:
                for chunk in response.iter_content(65536):
                    stream.write(chunk)
        return {"url": url, "file_name": save_full_name}

    def download_album(self, album:str, save_path="./"):
        """ Recursively download an album
            :param album: [required] album_id/album_path
            :param save_path: [required] target path
        """
        # print (f"{album_id}:{save_path}")
        album_id = self.album_path2id_assert(album)
        os.makedirs(save_path, exist_ok=True)
        
        album_info = self.get_album(album_id)
        if "albums" in album_info["resource"].keys():
            downloaded_title = []
            for album in album_info["resource"]["albums"]:
                album_id = album["id"]
                album_title = safe_name(album["title"])
                if album_title in downloaded_title:
                    album_title += f".[{album["id"]}]"
                else:
                    downloaded_title.append(album_title)
                self.download_album(album_id, os.path.join(save_path, album_title))
        
        for photo in album_info["resource"]["photos"]:
            photo_id = photo["id"]
            file_name = safe_name(photo["title"])
            photo_url = photo["size_variants"]["original"]["url"]
            file_name = self._with_extension(file_name, photo_url)
            full_name = os.path.join(save_path, file_name)
            stem, ext = os.path.splitext(full_name)
            suffix = safe_name(photo_id)
            while os.path.normcase(full_name) in self._file_name_list or os.path.isdir(full_name):
                full_name = f"{stem}.[{suffix}]{ext}"
                suffix += "_"
            self._file_name_list.add(os.path.normcase(full_name))
            self._futures.append(self._tasks_pool.submit(self.download_photo, photo_url, full_name))

    @staticmethod
    def _with_extension(name, url):
        ext = os.path.splitext(urlsplit(url).path)[1]
        if ext[1:].isalnum() and not name.lower().endswith(ext.lower()):
            return name + ext
        return name

    def upload_album(self, album:str, path:str, skip_exist_photo=False):
        """ Used to upload folders to the specified directory
            :param album: album
            :param path: [required] directory to upload
            :param skip_exist_photo: skip exist photo, default is False
        """
        album_id = self.album_path2id_assert(album)
        res = self.get_album(album_id)
        # cur_title = res["resource"]["title"]
        if self._verbose:
            print (f"album_id: {album_id}, album: {album}")
            print (res)
        if not res["config"]["is_accessible"]:
            raise RuntimeError(f"{album_id} Not accessible")
        title_id_map = {}
        for album in res["resource"]["albums"]:
            if album["title"] in title_id_map.keys():
                continue
            title_id_map[album["title"]] = album["id"]
        
        photo_title_list = []
        if skip_exist_photo:
            for photo in res["resource"]["photos"]:
                photo_title_list.append(photo["title"])
            # print (photo_title_list)
        
        for entry_name in os.listdir(path):
            tmp_name = os.path.join(path, entry_name)
            if os.path.isdir(tmp_name):
                id = title_id_map.get(entry_name)
                if not id:
                    id = self.create_album(album_id, entry_name)
                self.upload_album(id, tmp_name, skip_exist_photo)
            elif os.path.isfile(tmp_name):
                # 这里不判断文件是否能够上传 交由api判断 Test: 上传非图片文件、上传视频
                if skip_exist_photo and (os.path.basename(entry_name) in photo_title_list):
                    # print (f"{entry_name} is exist")
                    continue
                self._futures.append(self._tasks_pool.submit(self.upload_photo, album_id, tmp_name))
    
    def album_path2id(self, album_path: str):
        """ Get `album_id` based on `album_path` may return multiple matching results. if you are not root user, will use get_album to get album_id, which requires multiple requests.
            :param album_path: [required] If the album path does not start with `/`, it returns `[album_path]` itself. If it starts with `/`, it returns `[None]`
            :return: Returns a `list` containing all matching `album_id`
        """
        if album_path in ["/", None, ""]:
            return [None]

        if album_path[0] != "/":
            return [album_path]
        
        path_titles = album_path.strip('/').split('/')
        res_list = []

        tree_data = self.get_full_tree()
        if isinstance(tree_data, dict): # may be {'message': 'Insufficient privileges', 'exception': 'UnauthorizedException'}
            if tree_data['message']=="Insufficient privileges":
                # print (f"无权限 尝试通过get_album获取album_id")
                def find_id(album_id, path_titles_part):
                    if len(path_titles_part) == 0:
                        return [album_id]
                    albums = self.get_album(album_id)["resource"]["albums"]
                    if len(albums) == 0:
                        return []
                    for album in albums:
                        if album['title'] == path_titles_part[0]:
                            return find_id(album['id'], path_titles_part[1:])
                    return []
                        
                albums = self.get_albums()["albums"]
                for album in albums:
                    if album['title'] == path_titles[0]:
                        res_list += find_id(album['id'], path_titles[1:])
                return res_list
            else:
                raise RuntimeError(f"{str(tree_data)}")

        id_album_dict = {album['id']: album for album in tree_data}

        def find_paths(path_titles, cur_id):
            if len(path_titles) == 0:
                if cur_id:
                    res_list.append(cur_id)
                return 

            cur_name = path_titles.pop(0)
            cur_name_album_list = [album for album in id_album_dict.values() if album["title"]==cur_name]

            for cur_name_album in cur_name_album_list:
                if cur_name_album["parent_id"] == cur_id:
                    find_paths(path_titles.copy(), cur_name_album["id"])

        find_paths(path_titles.copy(), None)

        return res_list
    
    def album_path2id_assert(self, title_path:str):
        """ The difference from `album_path2id` is that this method does not accept multiple album matches
            :param title_path: [required] album_path
            :return: album_id list, **:raise RuntimeError:** If there is no unique result, an exception is thrown.
        """
        res = self.album_path2id(title_path)
        if len(res) != 1:
            raise RuntimeError(f"{title_path} There are multiple matching results or no matching results {str(res)}If multiple matches are allowed, use album_path2id")
        return res[0]

    def album_id2path(self, album_id):
        """ Get `album_path` based on `album_id`. if you are not root user, will use get_album to get album_id, which requires multiple requests.
        :param album_id: [required] album_id
        :return: album_path
        """
        if not album_id:
            return "/"
        if album_id[0] == '/':
            return album_id
        tree_data = self.get_full_tree()
        path = []

        if isinstance(tree_data, dict): # may be {'message': 'Insufficient privileges', 'exception': 'UnauthorizedException'}
            if tree_data['message']=="Insufficient privileges":
                # print ("无权限，通过get_album获取album_path")
                path = []
                while True:
                    album_info = self.get_album(album_id)
                    path.insert(0, album_info["resource"]["title"])
                    if not album_info["resource"].get("parent_id"):
                        break
                    album_id = album_info["resource"]["parent_id"]
                return "/"+"/".join(path)
            else:
                raise RuntimeError(f"{str(tree_data)}")
        
        id_album_dict = {album['id']: album for album in tree_data}
        
        if album_id == "unsorted":
            return "/"
        if album_id not in id_album_dict:
            return ""
        
        cur_id = album_id
        while True:
            album = id_album_dict.get(cur_id, None)
            path.insert(0, album["title"])
            cur_id = album['parent_id']
            if cur_id == None:
                break

        return "/"+"/".join(path)
    
    def get_album_tree(self):
        """ Build album tree structure
            :return: `list`, tree structure
        """
        albums = self.get_target_list_albums()
        albums_map = {album["id"]: {**album, "children": []} for album in albums}
        tree = []
    
        duplicate_titles = {}
        for album in albums:
            title = album["title"]
            if title in duplicate_titles:
                duplicate_titles[title].append(album["id"])
            else:
                duplicate_titles[title] = [album["id"]]
        duplicate_titles = {k: v for k, v in duplicate_titles.items() if len(v) > 1}
    
        get_album_cache = {}
    
        def get_parent_id(album_id):
            if album_id in get_album_cache:
                return get_album_cache[album_id]
            try:
                album_info = self.get_album(album_id)
                parent_id = album_info["resource"].get("parent_id")
                get_album_cache[album_id] = parent_id
                return parent_id
            except Exception as e:
                return None
    
        for title, album_ids in duplicate_titles.items():
            for album_id in album_ids:
                get_parent_id(album_id)
    
        for album in albums:
            album_id = album["id"]
            title = album["title"]
            
            if title in duplicate_titles:
                parent_id = get_album_cache.get(album_id)
                if parent_id and parent_id in albums_map:
                    albums_map[parent_id]["children"].append(albums_map[album_id])
                else:
                    tree.append(albums_map[album_id])
            else:
                title_parts = title.split("/")
                if len(title_parts) == 1:
                    tree.append(albums_map[album_id])
                else:
                    parent_title = "/".join(title_parts[:-1])
                    parent = next(
                        (a for a in albums if a["title"] == parent_title),
                        None
                    )
                    if parent:
                        albums_map[parent["id"]]["children"].append(albums_map[album_id])
                    else:
                        tree.append(albums_map[album_id])

        return tree

