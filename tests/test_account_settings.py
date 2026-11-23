"""Account changes must verify ownership, reject conflicts, and revoke old cookies."""
import secrets
import unittest
from werkzeug.security import check_password_hash

try:
    import server
    import db
    db.fetch_one("SELECT 1 AS ok")
    DB_ERROR = None
except Exception as exc:
    DB_ERROR = exc


@unittest.skipIf(DB_ERROR is not None, f"database not reachable: {DB_ERROR}")
class AccountSettingsTest(unittest.TestCase):
    def setUp(self):
        self.client = server.app.test_client()
        self.name = "apitest_" + secrets.token_hex(6)
        self.password = secrets.token_hex(10)
        result = self.client.post('/api/auth/register', json={
            'username': self.name, 'password': self.password, 'confirmPassword': self.password,
        })
        self.assertEqual(result.status_code, 200)
        self.uid = result.get_json()['user']['id']

    def tearDown(self):
        db.execute('DELETE FROM users WHERE id = %s', (self.uid,))

    def profile(self, **changes):
        payload = dict(username=self.name, email='', displayName='Student', currentPassword=self.password)
        payload.update(changes)
        return self.client.put('/api/auth/profile', json=payload)

    def change(self, **changes):
        payload = dict(currentPassword=self.password, newPassword='a-new-password-123', confirmPassword='a-new-password-123')
        payload.update(changes)
        return self.client.put('/api/auth/password', json=payload)

    def test_profile_persists_and_login_uses_new_username(self):
        new_name = self.name + '_new'
        result = self.profile(username=new_name, email=new_name + '@example.com', id=999)
        self.assertEqual(result.status_code, 200)
        user = self.client.get('/api/auth/me').get_json()['user']
        self.assertEqual((user['id'], user['username'], user['displayName']), (self.uid, new_name, 'Student'))
        self.client.post('/api/auth/logout')
        self.assertEqual(self.client.post('/api/auth/login', json={'username': self.name, 'password': self.password}).status_code, 401)
        self.assertEqual(self.client.post('/api/auth/login', json={'username': new_name, 'password': self.password}).status_code, 200)

    def test_wrong_password_cannot_modify_profile_or_password(self):
        self.assertEqual(self.profile(currentPassword='incorrect').status_code, 403)
        self.assertEqual(self.change(currentPassword='incorrect').status_code, 403)
        self.assertEqual(self.client.get('/api/auth/me').get_json()['user']['username'], self.name)

    def test_confirmation_validation_and_hash_storage(self):
        self.assertEqual(self.change(confirmPassword='different').status_code, 400)
        self.assertEqual(self.change(newPassword='short', confirmPassword='short').status_code, 400)
        self.assertEqual(self.change().status_code, 200)
        row = db.fetch_one('SELECT password_hash FROM users WHERE id = %s', (self.uid,))
        self.assertNotEqual(row['password_hash'], 'a-new-password-123')
        self.assertTrue(check_password_hash(row['password_hash'], 'a-new-password-123'))
        self.client.post('/api/auth/logout')
        self.assertEqual(self.client.post('/api/auth/login', json={'username': self.name, 'password': self.password}).status_code, 401)
        self.assertEqual(self.client.post('/api/auth/login', json={'username': self.name, 'password': 'a-new-password-123'}).status_code, 200)

    def test_password_change_revokes_other_sessions(self):
        other = server.app.test_client()
        other.post('/api/auth/login', json={'username': self.name, 'password': self.password})
        self.assertEqual(self.change().status_code, 200)
        self.assertEqual(self.client.get('/api/auth/me').status_code, 200)
        self.assertEqual(other.get('/api/auth/me').status_code, 401)
        self.assertEqual(other.put('/api/auth/profile', json={}).status_code, 401)

    def test_profile_validation_and_duplicate_email(self):
        self.assertEqual(self.profile(username='bad spaces').status_code, 400)
        self.assertEqual(self.profile(email='invalid').status_code, 400)
        self.assertEqual(self.profile(displayName='x' * 101).status_code, 400)
        self.assertEqual(self.profile(username=[]).status_code, 400)
        self.assertEqual(self.profile(email='unique-' + self.name + '@example.com').status_code, 200)
        another = server.app.test_client()
        result = another.post('/api/auth/register', json={
            'username': self.name + '_other', 'password': self.password,
            'email': 'unique-' + self.name + '@example.com',
        })
        self.assertEqual(result.status_code, 409)

    def test_settings_require_login_json_and_same_origin(self):
        anonymous = server.app.test_client()
        self.assertEqual(anonymous.put('/api/auth/profile', json={}).status_code, 401)
        self.assertEqual(anonymous.put('/api/auth/password', json={}).status_code, 401)
        self.assertEqual(self.client.put('/api/auth/profile', data='username=test').status_code, 400)
        self.assertEqual(self.client.put('/api/auth/profile', json={}, headers={'Origin': 'https://unrelated.example'}).status_code, 400)

    def test_registration_rejects_confirmation_mismatch(self):
        result = self.client.post('/api/auth/register', json={
            'username': self.name + '_other', 'password': self.password, 'confirmPassword': 'different',
        })
        self.assertEqual(result.status_code, 400)


if __name__ == '__main__':
    unittest.main()
