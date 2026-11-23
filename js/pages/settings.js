/* Account settings: profile and password changes use the signed-in session. */
(function () {
    'use strict';
    const profile = document.getElementById('profileForm');
    const passwords = document.getElementById('passwordForm');
    const byId = id => document.getElementById(id);
    function clearSecrets() {
        [profile, passwords].forEach(form => {
            form.querySelectorAll('[autocomplete="current-password"], [autocomplete="new-password"]').forEach(field => { field.value = ''; });
            resetPasswordVisibility(form);
        });
    }
    function populate() {
        clearSecrets();
        ['profileStatus', 'passwordStatus'].forEach(id => { byId(id).hidden = true; });
        if (!currentUser) return;
        byId('settingsName').value = currentUser.displayName || '';
        byId('settingsUsername').value = currentUser.username || '';
        byId('settingsEmail').value = currentUser.email || '';
    }
    async function save(form, statusId, path, payload, success) {
        const status = byId(statusId);
        const button = form.querySelector('[type="submit"]');
        button.disabled = true;
        status.hidden = false;
        status.className = 'upload-status loading';
        status.textContent = 'Saving…';
        try {
            const result = await _authFetch(path, { method: 'PUT', body: JSON.stringify(payload) });
            if (!result.ok || !result.data || !result.data.ok) {
                if (result.status === 401) {
                    currentUser = null;
                    clearSecrets();
                    showAuthOverlay();
                }
                throw new Error(result.data && result.data.error || 'Unable to save. Please try again.');
            }
            if (result.data.user) {
                currentUser = Object.assign({}, currentUser, result.data.user);
                paintUserPill();
            }
            // Clear submitted credentials without disrupting the other form.
            form.querySelectorAll('[autocomplete="current-password"], [autocomplete="new-password"]').forEach(field => { field.value = ''; });
            resetPasswordVisibility(form);
            status.className = 'upload-status success';
            status.textContent = success;
        } catch (error) {
            status.className = 'upload-status error';
            status.textContent = error.message || 'Unable to connect. Please try again.';
        } finally {
            button.disabled = false;
        }
    }
    profile.addEventListener('submit', event => {
        event.preventDefault();
        save(profile, 'profileStatus', '/api/auth/profile', {
            displayName: byId('settingsName').value.trim(),
            username: byId('settingsUsername').value.trim(),
            email: byId('settingsEmail').value.trim(),
            currentPassword: byId('profilePassword').value,
        }, 'Profile updated. Use your saved username next time you sign in.');
    });
    passwords.addEventListener('submit', event => {
        event.preventDefault();
        const next = byId('settingsNewPassword');
        const confirmation = byId('settingsConfirmPassword');
        if (next.value !== confirmation.value) {
            const status = byId('passwordStatus');
            status.hidden = false;
            status.className = 'upload-status error';
            status.textContent = 'Passwords do not match.';
            confirmation.focus();
            return;
        }
        save(passwords, 'passwordStatus', '/api/auth/password', {
            currentPassword: byId('settingsCurrentPassword').value,
            newPassword: next.value,
            confirmPassword: confirmation.value,
        }, 'Password updated. Other sessions have been signed out.');
    });
    Quizer.router.register({ name: 'settings', onEnter: populate, onLeave: clearSecrets });
    document.addEventListener('quizer:signed-in', populate);
})();
