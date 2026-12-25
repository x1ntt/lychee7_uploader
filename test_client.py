import unittest
from unittest.mock import Mock
from pychee7 import LycheeClient
from pychee7.pychee7 import safe_name


class ClientTests(unittest.TestCase):
    def setUp(self):
        self.client = LycheeClient.__new__(LycheeClient)
        self.client._sess = Mock()

    def test_pages(self):
        self.client._sess.get.return_value.json.side_effect = [
            {"config": {}, "resource": {"has_albums": True}},
            {"data": ["child"], "last_page": 1},
            {"photos": ["first"], "last_page": 2},
            {"photos": ["last"], "last_page": 2},
        ]
        resource = self.client.get_album("id")["resource"]
        self.assertEqual(resource["albums"], ["child"])
        self.assertEqual(resource["photos"], ["first", "last"])

    def test_duplicate_paths(self):
        self.client.get_full_tree = lambda: [
            {"parent_id": None, "id": i, "title": "same"} for i in ("a", "b")]
        self.assertEqual(self.client.album_path2id("/same"), ["a", "b"])
        with self.assertRaises(RuntimeError):
            self.client.delete_albums(["/same"])
        self.client._sess.delete.assert_not_called()

    def test_multiple_sources(self):
        self.client.get_target_list_albums = lambda: [{"id": "a"}, {"id": "b"}]
        self.client._pages = Mock(side_effect=[[], [{"id": "p"}], [{"id": "p"}]])
        with self.assertRaises(ValueError):
            self.client.delete_photo(["p"])
        self.client._sess.delete.assert_not_called()

    def test_filename(self):
        self.assertNotIn("/", safe_name("../folder"))
        self.assertEqual(self.client._with_extension("test", "https://example.org/a.jpg?q=1"), "test.jpg")
