/* CSM DRIVE — Android bridge. Does nothing in a normal browser; inside the Android app it
   wires the Settings → "Auto Backup" panel to the native CsmBackup plugin. */
(function () {

    /* ── Capacitor ready হওয়া পর্যন্ত wait করে, তারপর init চালায় ── */
    var attempts = 0;
    function waitForCapacitor() {
        var cap = window.Capacitor;
        if (cap && cap.isNativePlatform && cap.isNativePlatform()) {
            init(cap);
        } else if (attempts++ < 30) {
            setTimeout(waitForCapacitor, 300); // ৯ সেকেন্ড পর্যন্ত try করবে
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', waitForCapacitor);
    } else {
        waitForCapacitor();
    }

    function init(cap) {
        const B = cap.registerPlugin('CsmBackup');
        const $ = id => document.getElementById(id);

        /* 1) hand the Firebase login to the native side (so backups work with the app closed) */
        const sendAuth = d => { try { B.setAuth(d); } catch (e) { console.warn('[bridge] setAuth', e); } };
        window.addEventListener('csm-auth', e => sendAuth(e.detail));
        if (window.__csmAuth) sendAuth(window.__csmAuth);

        /* 2) blob: downloads don't work in WebView — save them to Downloads/CSM Drive instead */
        document.addEventListener('click', async e => {
            const a = e.target.closest && e.target.closest('a[download][href^="blob:"]');
            if (!a) return;
            e.preventDefault(); e.stopPropagation();
            try {
                const blob = await (await fetch(a.href)).blob();
                const b64 = await new Promise((res, rej) => {
                    const r = new FileReader();
                    r.onload = () => res(String(r.result).split(',')[1]);
                    r.onerror = rej; r.readAsDataURL(blob);
                });
                await B.saveFile({ name: a.download || 'file', mime: blob.type || 'application/octet-stream', base64: b64 });
                if (window.showToast) window.showToast('Saved to Downloads/CSM Drive', 'success');
            } catch (err) { if (window.showToast) window.showToast('Save failed: ' + (err.message || err), 'error'); }
        }, true);

        /* 3) Auto-backup settings panel */
        const sec = $('settingsAndroidSection');
        if (!sec) return;
        sec.classList.remove('hidden');
        const stateEl = $('abStatus'), listEl = $('abAlbums');
        let albums = [];

        async function refreshStatus() {
            try {
                const s = await B.getStatus();
                const icon = { ok: '✅', idle: '✅', warn: '⚠️', error: '❌' }[s.state] || 'ℹ️';
                stateEl.innerHTML = `${icon} ${s.msg || 'প্রস্তুত'}<br>বাকি: <b>${s.pending}</b> · ব্যর্থ: <b>${s.failed}</b> · মোট আপলোড: <b>${s.uploaded}</b>` +
                    (s.loggedIn ? '' : '<br>❌ লগইন করা হয়নি');
            } catch (e) { stateEl.textContent = 'Status: ' + (e.message || e); }
        }

        async function loadAlbums() {
            try {
                const p = await B.ensurePermission();
                if (!p.granted) { listEl.innerHTML = '<div class="settings-row-sub">গ্যালারির অনুমতি দিন, তারপর আবার চাপুন।</div>'; return; }
                const [cfg, r] = await Promise.all([B.getConfig(), B.getAlbums()]);
                albums = r.albums.sort((a, b) => b.count - a.count);
                $('abWifi').checked = cfg.wifiOnly; $('abCharge').checked = cfg.chargingOnly;
                $('abMax').value = cfg.maxMb; $('abEnabled').checked = cfg.enabled !== false;
                listEl.innerHTML = albums.map(a =>
                    `<label style="display:flex;gap:8px;align-items:center;padding:6px 0"><input type="checkbox" data-id="${a.id}" ${a.selected ? 'checked' : ''}>
                     <span>${a.name.replace(/</g, '&lt;')}</span><span class="settings-row-sub" style="margin-left:auto">${a.count}</span></label>`).join('');
                refreshStatus();
            } catch (e) { listEl.textContent = 'Error: ' + (e.message || e); }
        }

        $('abLoad').onclick = loadAlbums;
        $('abSave').onclick = async () => {
            const chosen = [...listEl.querySelectorAll('input[type=checkbox]:checked')]
                .map(i => albums.find(a => a.id === i.dataset.id)).filter(Boolean);
            await B.setConfig({
                albums: chosen.map(a => ({ id: a.id, name: a.name })),
                includeExisting: $('abExisting').checked,
                wifiOnly: $('abWifi').checked, chargingOnly: $('abCharge').checked,
                maxMb: parseFloat($('abMax').value) || 50, enabled: $('abEnabled').checked
            });
            if (window.showToast) window.showToast('Auto backup saved', 'success');
            refreshStatus();
        };
        $('abNow').onclick = async () => { await B.backupNow(); if (window.showToast) window.showToast('Backup শুরু হচ্ছে…', 'info'); setTimeout(refreshStatus, 4000); };
        $('abRetry').onclick = async () => { await B.retryFailed(); refreshStatus(); };
        $('abBattery').onclick = async () => { const r = await B.batteryExempt(); if (r.already && window.showToast) window.showToast('Battery optimization আগেই বন্ধ', 'success'); };
        $('abAuto').onclick = () => B.openAutoStart();
        $('abRefresh').onclick = refreshStatus;
        refreshStatus();
        setInterval(() => { if (!document.hidden) refreshStatus(); }, 15000);
    }

})();
