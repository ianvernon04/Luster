/* ===== Team: everyone signs in as themselves; roles decide what they see; booking alerts reach the right phone =====
   - Owners and managers invite people from Settings → Team. The invite is a link (sent from the studio's own phone or
     email, like every other message) that works for the invited email only, once, for 14 days.
   - Workers (providers, front desk) see the whole calendar and every client; providers see only their own sales. Prices,
     services, team, hours and settings are for owners and managers (the database refuses anyone else anyway).
   - Whoever's name is on an appointment hears about it (booked, moved, cancelled, checked in): in the app, and as a phone
     notification on devices that turned alerts on (the "push" edge function sends them). */
const ROLE_LABEL = { owner: 'Owner', manager: 'Manager', front_desk: 'Front desk', provider: 'Provider' };
const ROLE_HELP = {
  manager: 'Runs the studio: prices, services, team, hours and reports.',
  front_desk: 'Books, checks in and checks out for everyone. No reports, prices or settings.',
  provider: 'Sees the whole calendar and every client, and only their own sales.',
};
function myRole() { return isLive() ? (st().live.role || 'owner') : 'owner'; }   // live businesses made before team logins were made by their owner
function canManage() { const r = myRole(); return r === 'owner' || r === 'manager'; }
function myStaffKey() { return isLive() && st().live.myStaff && staffById(st().live.myStaff) ? st().live.myStaff : null; }
function navAllowed(id) {
  if (canManage()) return true;
  if (id === 'memberships') return false;   // the studio's recurring revenue
  if (id === 'reports') return myRole() === 'provider' && !!myStaffKey();   // their own sales
  return true;
}
const inviteUrl = (token) => `${appBaseUrl()}?invite=${token}`;
const staffNameOf = (uuid) => { if (!uuid || !isLive()) return null; const s = staffById(Cloud.keyOf('staff', uuid)); return s ? s.name : null; };
const fmtShortDay = (iso) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

/* ---------------------------------------------------------------- who signs in (Settings → Team) */
const Team = {
  data: null,
  async load(force = false) {
    if (!isLive() || !Cloud.available() || !canManage()) return;
    const biz = st().live.businessId; const d = this.data && this.data.biz === biz ? this.data : null;
    if (!force && d && (d.loading || Date.now() - d.at < 30000)) return;
    await Cloud.refreshUser(); if (!Cloud.user) return;
    this.data = { ...(d || { list: [], invites: [] }), biz, loading: true };
    const sb = Cloud.sb();
    try {
      const [m, i] = await Promise.all([
        sb.rpc('team', { p_business: biz }),
        sb.from('invites').select('id, email, role, staff_id, token, created_at, expires_at').eq('business_id', biz).is('accepted_at', null).is('revoked_at', null).order('created_at', { ascending: false }),
      ]);
      if (m.error) throw new Error(m.error.message); if (i.error) throw new Error(i.error.message);
      this.data = { biz, list: m.data || [], invites: (i.data || []).filter((x) => new Date(x.expires_at) > new Date()), at: Date.now(), loading: false };
    } catch (e) { this.data = { biz, list: [], invites: [], at: Date.now(), loading: false, error: e.message }; }
    if (S.ui.view === 'settings' && S.ui.settingsTab === 'staff') rerenderContent();
  },
  // who may change this login (the database checks the same)
  canEdit(m) { if (m.role === 'owner') return !!m.is_me; if (m.role === 'manager') return myRole() === 'owner'; return canManage(); },
  grantable() { return myRole() === 'owner' ? ['provider', 'front_desk', 'manager'] : ['provider', 'front_desk']; },
  loginFor(staffKey) { const d = this.data; if (!d) return null; const uuid = Cloud.uuidOf('staff', staffKey); return uuid ? (d.list || []).find((m) => m.staff_id === uuid) || null : null; },
  inviteFor(staffKey) { const d = this.data; if (!d) return null; const uuid = Cloud.uuidOf('staff', staffKey); return uuid ? (d.invites || []).find((x) => x.staff_id === uuid) || null : null; },
};
function teamLoginsHtml() {
  if (!isLive()) return `<div class="card pad small muted" style="max-width:640px;margin-bottom:12px">${I.user} Once ${esc(st().business.name)} is online, each person here gets their own login: providers see their own book and sales, the front desk runs the calendar and checkout, and only you change prices and settings.</div>`;
  if (!Cloud.user) return `<div class="card pad small muted" style="max-width:640px;margin-bottom:12px">Sign in to see who has a login. <button class="btn sm" data-act="cloud-resume">Sign in</button></div>`;
  const d = Team.data;
  if (!d || (d.loading && !d.at)) return `<div class="card pad small muted" style="max-width:640px;margin-bottom:12px">Loading who signs in…</div>`;
  const rows = (d.list || []).map((m) => `<div class="list-row"><div class="avatar sm" style="${avatarStyle(m.email || '?')}">${esc((m.email || '?')[0].toUpperCase())}</div>
    <div class="grow" style="min-width:0"><div class="strong ellipsis">${esc(m.email || 'Unknown')}${m.is_me ? ' <span class="faint">(you)</span>' : ''}</div><div class="small muted">${esc(ROLE_LABEL[m.role] || m.role)} · ${esc(staffNameOf(m.staff_id) || 'No calendar column')}</div></div>
    ${Team.canEdit(m) ? `<button class="btn sm" data-act="member-edit" data-id="${m.user_id}">Change</button>` : ''}</div>`).join('');
  const inv = (d.invites || []).map((x) => `<div class="list-row"><div class="avatar sm" style="background:var(--surface-3);color:var(--ink-3)">${I.mail}</div>
    <div class="grow" style="min-width:0"><div class="strong ellipsis">${esc(x.email)} <span class="badge">Invited</span></div><div class="small muted">${esc(ROLE_LABEL[x.role])} · ${esc(staffNameOf(x.staff_id) || 'No calendar column')} · link works until ${fmtShortDay(x.expires_at)}</div></div>
    <button class="btn sm" data-act="invite-resend" data-id="${x.id}">Send again</button>${Team.grantable().includes(x.role) ? `<button class="btn sm ghost" data-act="invite-cancel" data-id="${x.id}">Cancel</button>` : ''}</div>`).join('');
  return `<div class="card pad col" style="gap:8px;max-width:640px;margin-bottom:12px">
    <div class="row between wrap"><div><div class="eyebrow">Who signs in</div><div class="small muted" style="margin-top:2px">Each person signs in with their own email. Whoever's name is on an appointment gets an alert.</div></div><button class="btn sm primary" data-act="invite-open">${I.plus}Invite someone</button></div>
    ${d.error ? `<div class="alert bad">${I.warn}<div>${esc(d.error)}</div></div>` : ''}
    <div class="list">${rows}${inv}</div></div>`;
}
// one line on each team card: whether this person signs in
function staffLoginLine(s) {
  if (!isLive() || !canManage() || !Team.data) return '';
  const m = Team.loginFor(s.id); const x = !m && Team.inviteFor(s.id);
  if (m) return `<div class="tiny faint" style="margin-top:8px">${I.user} Signs in as ${esc(m.email || '')} · ${esc(ROLE_LABEL[m.role])}</div>`;
  if (x) return `<div class="tiny faint" style="margin-top:8px">${I.mail} Invited ${esc(x.email)}</div>`;
  return s.bookable ? `<button class="btn ghost sm" style="margin-top:6px;padding-left:0" data-act="invite-open" data-staff="${s.id}">${I.plus}Give ${esc(s.name.split(' ')[0])} a login</button>` : '';
}

const columnOptions = (selKey, forUser) => {
  // calendar columns nobody else signs in as (and no one else is invited to)
  const d = Team.data || { list: [], invites: [] };
  const taken = new Set([...(d.list || []).filter((m) => m.user_id !== forUser && m.staff_id).map((m) => m.staff_id)]);
  return `<option value="">No calendar column</option>${bookableStaff().filter((s) => !taken.has(Cloud.uuidOf('staff', s.id))).map((s) => `<option value="${s.id}" ${s.id === selKey ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}`;
};
Modals.invite = (m) => ({
  title: 'Invite someone',
  body: `<form id="inv" class="col" style="gap:12px" onsubmit="return false">
    <div class="field"><label for="inv-email">Their email</label><input class="input" id="inv-email" name="email" type="email" inputmode="email" autocomplete="off" value="${esc(m.email || '')}"><div class="hint">They sign in with this email. The link works only for it.</div></div>
    <div class="field-row"><div class="field"><label for="inv-role">Role</label><select class="select" id="inv-role" name="role">${Team.grantable().map((r) => `<option value="${r}" ${r === (m.role || 'provider') ? 'selected' : ''}>${ROLE_LABEL[r]}</option>`).join('')}</select></div>
    <div class="field"><label for="inv-staff">Their calendar column</label><select class="select" id="inv-staff" name="staff">${columnOptions(m.staff || '', null)}</select></div></div>
    <div class="small muted">${Team.grantable().map((r) => `<div><b>${ROLE_LABEL[r]}:</b> ${esc(ROLE_HELP[r])}</div>`).join('')}</div>
    ${m.error ? `<div class="alert bad">${I.warn}<div>${esc(m.error)}</div></div>` : ''}
  </form>`,
  foot: `<button class="btn" data-act="close-modal">Cancel</button><button class="btn primary" data-act="invite-create" ${m.busy ? 'disabled' : ''}>${m.busy ? 'One moment…' : 'Make the invite link'}</button>`,
  mount: () => requestAnimationFrame(() => { if (!$('#modal-root').contains(document.activeElement)) $('#inv-email')?.focus(); }),
});
const inviteText = (x) => `Hi! Here's your login for ${st().business.name} on Luster, the studio's booking app:\n${inviteUrl(x.token)}\n\nSign up with ${x.email}. The link works for 14 days.`;
Modals.inviteReady = (m) => ({
  title: 'Send the invite',
  body: `<div class="col" style="gap:12px"><div class="small muted">Send this to ${esc(m.email)} from your phone or email. It works only for that email, once.</div>
    <textarea class="textarea" id="inv-text" rows="5" readonly>${esc(inviteText(m))}</textarea>
    <div class="alert info">${I.info}<div>After they join, they can turn on booking alerts in Settings → You on their phone.</div></div></div>`,
  foot: `<button class="btn ghost" data-act="close-modal">Done</button><div class="grow"></div><button class="btn" data-act="invite-copy">Copy</button><button class="btn" data-act="invite-email">Email it</button><button class="btn primary" data-act="invite-text">Text it</button>`,
});
Modals.member = (m) => {
  const mem = ((Team.data && Team.data.list) || []).find((x) => x.user_id === m.id); if (!mem) return null;
  const owner = mem.role === 'owner';
  return {
    title: esc(mem.email || 'Login'),
    body: `<form id="mem" class="col" style="gap:12px" onsubmit="return false">
      <div class="field-row"><div class="field"><label for="mem-role">Role</label>${owner ? `<input class="input" value="Owner" disabled>` : `<select class="select" id="mem-role" name="role">${Team.grantable().map((r) => `<option value="${r}" ${r === mem.role ? 'selected' : ''}>${ROLE_LABEL[r]}</option>`).join('')}</select>`}</div>
      <div class="field"><label for="mem-staff">Calendar column</label><select class="select" id="mem-staff" name="staff">${columnOptions(mem.staff_id ? Cloud.keyOf('staff', mem.staff_id) : '', mem.user_id)}</select><div class="hint">${owner ? 'Pick yours to get alerts for your own bookings.' : 'Their bookings, alerts and sales.'}</div></div></div>
      ${m.error ? `<div class="alert bad">${I.warn}<div>${esc(m.error)}</div></div>` : ''}
    </form>`,
    foot: `${owner ? '' : '<button class="btn danger" data-act="member-remove">Remove login</button>'}<div class="grow"></div><button class="btn" data-act="close-modal">Cancel</button><button class="btn primary" data-act="member-save" ${m.busy ? 'disabled' : ''}>Save</button>`,
  };
};
Object.assign(Actions, {
  'invite-open': (el) => { if (!isLive()) return; openModal('invite', { staff: (el && el.dataset && el.dataset.staff) || '', role: 'provider' }); },
  'invite-create': async () => {
    const m = S.ui.modal; const v = formValues($('#inv')); const email = (v.email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return openModal('invite', { ...m, email, role: v.role, staff: v.staff, error: 'Enter their email address.' });
    openModal('invite', { ...m, email, role: v.role, staff: v.staff, busy: true, error: '' });
    const { data, error } = await Cloud.sb().rpc('create_invite', { p_business: st().live.businessId, p_email: email, p_role: v.role, p_staff: v.staff ? Cloud.uuidOf('staff', v.staff) : null });
    if (error) return openModal('invite', { ...m, email, role: v.role, staff: v.staff, busy: false, error: /not allowed/.test(error.message) ? 'Only owners and managers can invite people.' : error.message });
    openModal('inviteReady', { email, token: data }); Team.load(true);
  },
  'invite-resend': (el) => { const x = ((Team.data && Team.data.invites) || []).find((i) => i.id === el.dataset.id); if (x) openModal('inviteReady', { email: x.email, token: x.token }); },
  'invite-cancel': (el) => confirmModal('Cancel this invite?', 'The link stops working. You can always send a new one.', 'Cancel invite', async () => {
    const { error } = await Cloud.sb().rpc('revoke_invite', { p_invite: el.dataset.id });
    if (error) toast(esc(error.message), 'bad'); else toast('Invite cancelled'); Team.load(true);
  }),
  'invite-copy': () => { const m = S.ui.modal; copyText(inviteText(m), $('#inv-text')); toast('Invite copied'); },
  'invite-email': () => { const m = S.ui.modal; openHref(mailHref(m.email, `Your login for ${st().business.name}`, inviteText(m))); },
  'invite-text': () => { const m = S.ui.modal; openHref(smsHref('', inviteText(m))); },
  'member-edit': (el) => openModal('member', { id: el.dataset.id }),
  'member-save': async () => {
    const m = S.ui.modal; const mem = Team.data.list.find((x) => x.user_id === m.id); const v = formValues($('#mem'));
    openModal('member', { ...m, busy: true, error: '' });
    const { error } = await Cloud.sb().rpc('set_member', { p_business: st().live.businessId, p_user: m.id, p_role: mem.role === 'owner' ? 'owner' : v.role, p_staff: v.staff ? Cloud.uuidOf('staff', v.staff) : null });
    if (error) return openModal('member', { ...m, busy: false, error: /not allowed/.test(error.message) ? 'You can\'t change this login.' : error.message });
    closeModal(); toast('Saved'); await Team.load(true); if (mem.is_me) Cloud.sync();
  },
  'member-remove': () => {
    const m = S.ui.modal; const mem = Team.data.list.find((x) => x.user_id === m.id);
    confirmModal(`Remove ${esc(mem.email)}?`, 'They can no longer sign in to this business, on any device. Their past work stays in the records.', 'Remove login', async () => {
      const { error } = await Cloud.sb().rpc('remove_member', { p_business: st().live.businessId, p_user: m.id });
      if (error) toast(esc(/not allowed/.test(error.message) ? 'You can\'t remove this login.' : error.message), 'bad'); else toast('Login removed'); Team.load(true);
    }, true);
  },
});

/* ---------------------------------------------------------------- joining from an invite link (?invite=…) */
const INVITE_KEY = 'luster.invite';
const Join = {
  async open(token) {
    if (!Cloud.available()) return toast('Open this link at www.nwluster.com to join.', 'bad');
    try { localStorage.setItem(INVITE_KEY, token); } catch (e) {}   // still here after they confirm their email
    openModal('join', { token, loading: true });
    const [{ data: info, error }] = await Promise.all([Cloud.sb().rpc('invite_info', { p_token: token }), Cloud.refreshUser()]);
    if (error || !info) return openModal('join', { token, dead: 'This invite link doesn\'t work. Ask whoever sent it for a new one.' });
    const me = Cloud.user && (Cloud.user.email || '').toLowerCase();
    if (info.status === 'accepted' && me === info.email) return this.accept(token, info);
    if (info.status !== 'open') return openModal('join', { token, info, dead: info.status === 'expired' ? 'This invite has expired. Ask for a new one.' : info.status === 'accepted' ? 'This invite was already used. Sign in with the email it was for.' : 'This invite was cancelled. Ask for a new one.' });
    openModal('join', { token, info, mode: me === info.email ? 'join' : me ? 'other' : 'signup' });
  },
  async accept(token, info) {
    openModal('join', { ...(S.ui.modal || {}), token, info, busy: true, error: '' });
    const { data: b, error } = await Cloud.sb().rpc('accept_invite', { p_token: token });
    if (error) return openModal('join', { token, info, mode: 'join', error: error.message });
    try { localStorage.removeItem(INVITE_KEY); } catch (e) {}
    const idx = workspaces(); if (!idx.some((w) => w.id === b.id)) { idx.push({ id: b.id, name: b.name, templateId: b.template_id || 'facial', live: { businessId: b.id, slug: b.slug, timezone: b.timezone }, opts: {}, createdAt: todayStr() }); saveIndex(idx); }
    try {   // they're in: from here on, a hiccup on screen must not send them back to the invite
      closeModal(); await switchWorkspace(b.id);
      st().live.role = b.role; saveState();
      S.ui = defaultUI(); App.go('calendar');
      try { history.replaceState(null, '', `${location.pathname}?signin`); } catch (e) {}   // "Add to Home Screen" from here opens their studio's sign-in
      toast(`Welcome to ${esc(b.name)}`);
      openModal('alertsIntro', {});
    } catch (e) { Diag.report('error', `after joining: ${e.message}`); closeModal(); App.render(); }
  },
};
// they confirmed their email from a phone that lost the ?invite (or opened the app later): pick the invite back up
function pendingInvite() { try { return localStorage.getItem(INVITE_KEY); } catch (e) { return null; } }
Modals.join = (m) => {
  const title = m.info ? `Join ${esc(m.info.business)}` : 'Join your studio';
  if (m.loading) return { title, body: '<div class="small muted">Opening your invite…</div>' };
  if (m.dead) return { title, body: `<div class="alert warn">${I.warn}<div>${esc(m.dead)}</div></div>`, foot: '<button class="btn primary" data-act="join-dismiss">Close</button>' };
  const who = `as ${m.info.role === 'front_desk' ? 'front desk' : `a ${ROLE_LABEL[m.info.role].toLowerCase()}`}${m.info.staff ? ` (${esc(m.info.staff)}'s calendar)` : ''}`;
  const intro = `<div class="small muted">You're invited to ${esc(m.info.business)} on Luster ${who}. ${esc(ROLE_HELP[m.info.role] || '')}</div>`;
  if (m.mode === 'join') return { title, body: `<div class="col" style="gap:12px">${intro}<div class="small">Signed in as <b>${esc(Cloud.user ? Cloud.user.email : m.info.email)}</b>.</div>${m.error ? `<div class="alert bad">${I.warn}<div>${esc(m.error)}</div></div>` : ''}</div>`,
    foot: `<button class="btn" data-act="join-dismiss">Not now</button><button class="btn primary" data-act="join-accept" ${m.busy ? 'disabled' : ''}>${m.busy ? 'Joining…' : `Join ${esc(m.info.business)}`}</button>` };
  if (m.mode === 'other') return { title, body: `<div class="col" style="gap:12px">${intro}<div class="alert warn">${I.warn}<div>This invite is for <b>${esc(m.info.email)}</b>, and this device is signed in as ${esc(Cloud.user ? Cloud.user.email : '')}.</div></div></div>`,
    foot: `<button class="btn" data-act="join-dismiss">Not now</button><button class="btn primary" data-act="join-switch">Sign out and continue</button>` };
  const signin = m.mode === 'signin';
  return { title, body: `<form id="join" class="col" style="gap:12px" onsubmit="return false">${intro}
      <div class="field"><label>Email</label><input class="input" value="${esc(m.info.email)}" disabled></div>
      <div class="field"><label for="join-pass">${signin ? 'Your Luster password' : 'Choose a password'}</label><input class="input" id="join-pass" name="password" type="password" autocomplete="${signin ? 'current-password' : 'new-password'}">${signin ? '' : '<div class="hint">At least 8 characters.</div>'}</div>
      ${signin ? '' : '<div class="tiny faint">By creating a login you agree to the <a href="./terms.html" target="_blank" rel="noopener">terms</a> and <a href="./privacy.html" target="_blank" rel="noopener">privacy policy</a>.</div>'}
      ${m.error ? `<div class="alert bad">${I.warn}<div>${esc(m.error)}</div></div>` : ''}${m.info2 ? `<div class="alert info">${I.mail}<div>${esc(m.info2)}</div></div>` : ''}
    </form>`,
    foot: `<button class="btn ghost" data-act="join-mode">${signin ? 'New to Luster? Create a login' : 'Already have a Luster login?'}</button><button class="btn primary" data-act="join-submit" ${m.busy ? 'disabled' : ''}>${m.busy ? 'One moment…' : signin ? 'Sign in and join' : 'Create my login'}</button>`,
    mount: () => requestAnimationFrame(() => { if (!$('#modal-root').contains(document.activeElement)) $('#join-pass')?.focus(); }) };
};
Object.assign(Actions, {
  'join-dismiss': () => { closeModal(); },
  'join-accept': () => { const m = S.ui.modal; Join.accept(m.token, m.info); },
  'join-switch': async () => { const m = S.ui.modal; await Cloud.signOut(); openModal('join', { ...m, mode: 'signup', error: '' }); },
  'join-mode': () => { const m = S.ui.modal; openModal('join', { ...m, mode: m.mode === 'signin' ? 'signup' : 'signin', error: '', info2: '' }); },
  'join-submit': async () => {
    const m = S.ui.modal; const pw = formValues($('#join')).password || '';
    if (m.mode !== 'signin' && pw.length < 8) return openModal('join', { ...m, error: 'Use at least 8 characters for the password.' });
    openModal('join', { ...m, busy: true, error: '', info2: '' });
    try {
      if (m.mode === 'signin') await Cloud.signIn(m.info.email, pw);
      else {
        const r = await Cloud.signUp(m.info.email, pw, inviteUrl(m.token));
        if (r.needsConfirm) return openModal('join', { ...m, mode: 'signin', busy: false, info2: `We sent a confirmation link to ${m.info.email}. Tap it and you'll land in ${m.info.business}.` });
      }
      await Join.accept(m.token, m.info);
    } catch (e) { openModal('join', { ...m, busy: false, error: /already/i.test(e.message) ? 'That email already has a Luster login. Tap "Already have a Luster login?" and sign in.' : e.message }); }
  },
});

/* ---------------------------------------------------------------- booking alerts */
function b64uBytes(s) { const t = String(s).replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4)); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); }
function deviceName() { const ua = navigator.userAgent; return isAppleTouch() && !/iPhone|iPod/.test(ua) ? 'iPad' : /iPhone|iPod/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android phone' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows computer' : 'device'; }
const Alerts = {
  installed() { return !!(window.navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches)); },
  supported() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext !== false; },
  async registration() { try { return (await navigator.serviceWorker.getRegistration()) || null; } catch (e) { return null; } },
  // 'on' | 'off' | 'blocked' | 'install' (iPhone/iPad: from the Home Screen only) | 'unsupported'
  async status() {
    if (!this.supported()) return isAppleTouch() && !this.installed() ? 'install' : 'unsupported';
    const reg = await this.registration(); if (!reg) return isAppleTouch() && !this.installed() ? 'install' : 'unsupported';
    if (Notification.permission === 'denied') return 'blocked';
    const sub = await reg.pushManager.getSubscription().catch(() => null);
    return sub && Notification.permission === 'granted' ? 'on' : 'off';
  },
  async key() {
    const sb = Cloud.sb(); let k = null;
    const r = await sb.rpc('push_public_key'); if (!r.error) k = r.data;
    if (!k) { const f = await sb.functions.invoke('push', { body: { init: true } }); k = !f.error && f.data && f.data.publicKey; }
    if (!k) throw new Error('Phone alerts aren\'t switched on for Luster yet. Your alerts still show up here in the app.');
    return k;
  },
  async enable() {
    const reg = await this.registration(); if (!reg) throw new Error('Open Luster from your Home Screen to turn on alerts.');
    const perm = await Notification.requestPermission(); if (perm !== 'granted') return 'blocked';
    const want = b64uBytes(await this.key());
    let sub = await reg.pushManager.getSubscription();
    const had = sub && sub.options && sub.options.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
    if (sub && had && (had.length !== want.length || had.some((x, i) => x !== want[i]))) { await sub.unsubscribe().catch(() => {}); sub = null; }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
    const j = sub.toJSON();
    const { error } = await Cloud.sb().rpc('save_push_subscription', { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth, p_device: deviceName() });
    if (error) throw new Error(/check constraint/.test(error.message) ? 'This browser\'s alerts can\'t be used. Try Safari on iPhone, or Chrome.' : error.message);
    return 'on';
  },
  // this device stops getting alerts (turned off, or whoever was signed in signs out)
  async forget() {
    const reg = this.supported() ? await this.registration() : null; const sub = reg ? await reg.pushManager.getSubscription().catch(() => null) : null;
    if (!sub) return 'off';
    if (Cloud.user) { try { await Cloud.sb().rpc('drop_push_subscription', { p_endpoint: sub.endpoint }); } catch (e) {} }
    await sub.unsubscribe().catch(() => {});
    return 'off';
  },
  unread() { return isLive() ? (st().live.alerts || []).filter((a) => !a.read).length : 0; },
};
function alertsBell() {
  if (!isLive()) return '';
  const n = Alerts.unread();
  return `<button class="btn icon bell" data-act="alerts-open" aria-label="Alerts${n ? `, ${n} new` : ''}">${I.bell}${n ? `<span class="bell-dot">${n > 9 ? '9+' : n}</span>` : ''}</button>`;
}
const ALERT_ICON = { booked: 'calendar', moved: 'clock', cancelled: 'x', arrived: 'user', test: 'bell' };
function alertRows(list) {
  if (!list.length) return `<div class="small muted" style="padding:6px 2px">Nothing yet. When someone books with ${myStaffKey() ? 'you' : 'whoever signs in as them'}, it shows up here.</div>`;
  return `<div class="list">${list.map((a) => `<div class="list-row ${a.appt ? 'click' : ''}" ${a.appt ? `data-act="alert-go" data-id="${a.appt}"` : ''}><span class="alert-ic ${a.kind}">${I[ALERT_ICON[a.kind] || 'bell']}</span><div class="grow" style="min-width:0"><div class="strong ellipsis">${esc(a.title)}${a.read ? '' : ' <span class="badge accent">New</span>'}</div><div class="small muted">${esc(a.body)}</div></div><span class="tiny faint" style="white-space:nowrap">${esc(relAgo(a.at))}</span></div>`).join('')}</div>`;
}
function relAgo(iso) { const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000)); return m < 1 ? 'now' : m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} hr` : fmtShortDay(iso); }
Modals.alerts = () => ({ title: 'Your alerts', wide: false, body: alertRows((st().live && st().live.alerts) || []), foot: `<button class="btn" data-act="go" data-view="settings" data-tab="you">Alert settings</button><button class="btn primary" data-act="close-modal">Done</button>` });
Modals.alertsIntro = () => ({
  title: 'Get a buzz when someone books you',
  body: `<div class="col" style="gap:10px"><div class="small muted">Luster can tell this ${esc(deviceName())} when a client books, moves or cancels with you, and when they check in.</div>
    ${isAppleTouch() && !Alerts.installed() ? `<div class="alert info">${I.info}<div>On an iPhone or iPad, alerts work from the Home Screen: tap <b>Share</b>, then <b>Add to Home Screen</b>. Open Luster from there, sign in, and turn alerts on in Settings → You.</div></div>` : ''}</div>`,
  foot: `<button class="btn" data-act="close-modal">Later</button>${isAppleTouch() && !Alerts.installed() ? '' : '<button class="btn primary" data-act="alerts-enable">Turn on alerts</button>'}`,
});
async function markAlertsSeen() {
  if (!isLive()) return; const L = st().live; if (!(L.alerts || []).some((a) => !a.read)) return;
  L.alerts.forEach((a) => { a.read = true; }); saveState(); renderTopbar();
  if (Cloud.user) Cloud.sb().rpc('notifications_seen', { p_business: L.businessId }).then(() => {}, () => {});
}
Object.assign(Actions, {
  'alerts-open': () => { openModal('alerts'); markAlertsSeen(); },
  'alert-go': (el) => { closeModal(); const a = apptById(el.dataset.id); if (a) { S.ui.date = a.date; App.go('calendar'); openDrawer('appt', { id: a.id }); } else toast('That appointment isn\'t on this device yet. Syncing…'); },
  'alerts-enable': async () => {
    closeModal();
    try { const s = await Alerts.enable(); S.ui.alertState = s; toast(s === 'on' ? `Alerts are on for this ${esc(deviceName())}` : 'Alerts are blocked for Luster in this device\'s settings.', s === 'on' ? 'good' : 'bad'); }
    catch (e) { toast(esc(e.message), 'bad'); }
    if (S.ui.view === 'settings') rerenderContent();
  },
  'alerts-disable': async () => { S.ui.alertState = await Alerts.forget(); toast('Alerts are off for this device'); rerenderContent(); },
  'alerts-test': async () => {
    const { error } = await Cloud.sb().rpc('send_test_alert', { p_business: st().live.businessId });
    toast(error ? esc(error.message) : 'Sent. It should land on this device in a few seconds.', error ? 'bad' : 'good');
    if (!error) setTimeout(() => Cloud.sync(), 2500);
  },
});

/* ---------------------------------------------------------------- Settings → You */
function youTabHtml() {
  const L = st().live; const me = myStaffKey(); const s = me && staffById(me);
  const state = S.ui.alertState;
  const alertBody = state === 'on' ? `<div class="row wrap" style="gap:8px;align-items:center"><span class="badge good">${I.check}On for this ${esc(deviceName())}</span><button class="btn sm" data-act="alerts-test">Send a test</button><button class="btn sm ghost" data-act="alerts-disable">Turn off</button></div>`
    : state === 'blocked' ? `<div class="alert warn">${I.warn}<div>Alerts are blocked for Luster on this device. Allow them in the device's settings (Notifications → Luster), then come back here.</div></div>`
    : state === 'install' ? `<div class="alert info">${I.info}<div>On an iPhone or iPad, alerts work when Luster is on your Home Screen: tap <b>Share</b>, then <b>Add to Home Screen</b>. Open it from there, sign in, and turn alerts on here.</div></div>`
    : state === 'unsupported' ? `<div class="small muted">This browser can't show alerts. Your alerts still show up in the app (the bell on the calendar).</div>`
    : state === 'off' ? `<button class="btn primary" data-act="alerts-enable">Turn on alerts for this ${esc(deviceName())}</button>` : '<div class="small muted">Checking this device…</div>';
  return `<div class="col" style="gap:12px;max-width:640px">
    <div class="card pad col" style="gap:6px"><div class="eyebrow">Signed in</div><div class="strong">${esc(Cloud.user ? Cloud.user.email : 'Signed out')}</div>
      <div class="small muted">${esc(ROLE_LABEL[myRole()])} at ${esc(st().business.name)}${s ? ` · ${esc(s.name)}'s calendar` : ''}</div>
      <div class="row wrap" style="margin-top:6px"><button class="btn sm" data-act="${Cloud.user ? 'cloud-signout' : 'cloud-resume'}">${Cloud.user ? 'Sign out' : 'Sign in'}</button><button class="btn sm" data-act="workspaces">Switch business</button><button class="btn sm ghost" data-act="toggle-theme">Light / dark</button></div></div>
    <div class="card pad col" style="gap:8px"><div class="eyebrow">Booking alerts</div><div class="small muted">${s ? `When a client books, moves or cancels with ${esc(s.name.split(' ')[0])}, or checks in, this device can buzz.` : 'Alerts go to whoever signs in as the person on the appointment. Ask an owner or manager to link your login to your calendar column.'}</div>${alertBody}</div>
    <div class="card pad col" style="gap:6px"><div class="row between"><div class="eyebrow">Recent alerts</div>${(L.alerts || []).some((a) => !a.read) ? '<button class="btn sm ghost" data-act="alerts-seen">Mark all seen</button>' : ''}</div>${alertRows((L.alerts || []).slice(0, 12))}</div>
    ${canManage() ? '' : `<div class="card pad col" style="gap:6px"><div class="eyebrow">The studio's booking link</div><div class="strong" style="word-break:break-all">${esc(shortLink(L.slug))}</div><div class="row wrap"><button class="btn sm" data-act="cloud-copy">Copy link</button></div></div>`}
  </div>`;
}
Actions['alerts-seen'] = () => { markAlertsSeen(); rerenderContent(); };
// a tapped phone notification: show that appointment (syncing first if it's brand new to this device)
async function openAlertAppt(id, again = true) {
  if (!isLive()) return;
  const a = apptById(id);
  if (!a) { if (again && Cloud.user) { await Cloud.sync().catch(() => {}); return openAlertAppt(id, false); } return toast('That appointment isn\'t here. It may have been cancelled.', 'bad'); }
  closeModal(); S.ui.date = a.date; App.go('calendar'); openDrawer('appt', { id: a.id }); markAlertsSeen();
}
async function refreshAlertState() { const s = await Alerts.status(); if (s !== S.ui.alertState) { S.ui.alertState = s; if (S.ui.view === 'settings' && S.ui.settingsTab === 'you') rerenderContent(); } }
