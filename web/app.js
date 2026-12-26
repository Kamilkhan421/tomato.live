const SESSION_KEY = 'tomato_session';
const API_KEY = 'tomato_api_base';
const root = document.querySelector('#app');
const notice = document.querySelector('#notice');
const apiInput = document.querySelector('#api-url');
let session;
let authMode = 'login';
let orders = [];
let restaurants = [];
let offers = [];
let delays = [];
let refreshTimer;
let trackSource;
let locationWatch;
let locationTimer;
let lastPoint;

try {
  session = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
} catch {
  sessionStorage.removeItem(SESSION_KEY);
}
apiInput.value = localStorage.getItem(API_KEY) || window.TOMATO_API_BASE_URL || '';

function apiBase() {
  const base = (localStorage.getItem(API_KEY) || window.TOMATO_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('Save your deployed backend API URL above first.');
  return base;
}

function showNotice(message, success = false) {
  notice.textContent = message;
  notice.classList.toggle('success', success);
  notice.hidden = !message;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

async function request(path, options = {}) {
  const headers = { Accept: 'application/json', ...(options.headers || {}) };
  if (session?.token) headers.Authorization = `Bearer ${session.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${apiBase()}${path}`, {
    method: options.method || 'GET',
    headers,
    ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
  });
  let data;
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (!response.ok) throw new Error(data.error?.message || `Request failed (${response.status})`);
  return data;
}

function statusPill(status) {
  return `<span class="status-pill status-${escapeHtml(status).toLowerCase()}">${escapeHtml(status.replaceAll('_', ' '))}</span>`;
}

function etaText(seconds) {
  if (seconds == null) return 'ETA unavailable';
  if (seconds === 0) return 'Arrived';
  return `About ${Math.max(1, Math.ceil(seconds / 60))} min`;
}

function orderCard(order, role) {
  let actions = `<button class="button button-outline button-small" data-action="refresh">Refresh</button>`;
  if (role === 'customer') {
    actions = `<button class="button button-outline button-small" data-action="track" data-order="${escapeHtml(order.id)}">Live track</button>`;
    if (order.status === 'PLACED' && order.payment_status === 'pending') {
      actions += ` <button class="button button-soft button-small" data-action="pay" data-order="${escapeHtml(order.id)}">Demo pay</button>`;
    }
    if (order.status === 'PLACED') {
      actions += ` <button class="button button-outline button-small" data-action="cancel" data-order="${escapeHtml(order.id)}">Cancel</button>`;
    }
  } else if (role === 'restaurant') {
    if (order.status === 'PLACED' && order.payment_status === 'paid') {
      actions = `<button class="button button-primary button-small" data-action="status" data-order="${escapeHtml(order.id)}" data-status="ACCEPTED">Accept order</button>`;
    } else if (order.status === 'ACCEPTED') {
      actions = `<button class="button button-primary button-small" data-action="status" data-order="${escapeHtml(order.id)}" data-status="READY">Mark ready</button>`;
    }
    if (['PLACED', 'ACCEPTED', 'READY'].includes(order.status)) {
      actions += ` <button class="button button-outline button-small" data-action="cancel" data-order="${escapeHtml(order.id)}">Cancel</button>`;
    }
  } else if (role === 'rider') {
    if (order.status === 'READY' && order.rider_id === session.id) {
      actions = `<button class="button button-primary button-small" data-action="status" data-order="${escapeHtml(order.id)}" data-status="PICKED_UP">Picked up</button>`;
    } else if (order.status === 'PICKED_UP') {
      actions = `<button class="button button-primary button-small" data-action="status" data-order="${escapeHtml(order.id)}" data-status="DELIVERED">Delivered</button>`;
    }
  }
  const extra = role === 'customer'
    ? `<span>Payment: <strong>${escapeHtml(order.payment_status)}</strong></span>`
    : `<span>Customer: <strong>${escapeHtml(order.customer_id.slice(0, 8))}</strong></span>`;
  return `<article class="order-card">
    <div class="order-head">
      <div><h3>Order ${escapeHtml(order.id.slice(0, 8))}</h3>
        <div class="order-meta"><span>${extra}</span><span>ETA: <strong>${escapeHtml(etaText(order.eta_seconds))}</strong></span>
        ${order.rider_id ? `<span>Rider: <strong>${escapeHtml(order.rider_id.slice(0, 8))}</strong></span>` : ''}</div>
      </div>
      ${statusPill(order.status)}
    </div>
    <div class="order-actions">${actions}</div>
  </article>`;
}

function renderAuth() {
  root.innerHTML = `<section class="hero">
    <p class="eyebrow">Your delivery, in motion</p>
    <h1>From kitchen to doorstep, without the guesswork.</h1>
    <p>One live workspace for customers, restaurants, and riders. Follow every order from the first tap to the front door.</p>
  </section>
  <div class="auth-wrap">
    <section class="auth-card">
      <div class="auth-switch">
        <button type="button" class="${authMode === 'login' ? 'active' : ''}" data-action="auth-mode" data-mode="login">Sign in</button>
        <button type="button" class="${authMode === 'register' ? 'active' : ''}" data-action="auth-mode" data-mode="register">Create account</button>
      </div>
      <h2>${authMode === 'login' ? 'Welcome back' : 'Join Tomato Live'}</h2>
      <p>Use your customer, restaurant, or rider account to continue.</p>
      <form id="auth-form" class="auth-form">
        ${authMode === 'register' ? `<div class="field"><label for="auth-role">Account type</label>
          <select id="auth-role" name="role"><option value="customer">Customer</option><option value="restaurant">Restaurant</option><option value="rider">Rider</option></select></div>` : ''}
        <div class="field"><label for="auth-email">Email</label><input id="auth-email" name="email" type="email" autocomplete="email" required></div>
        <div class="field"><label for="auth-password">Password</label><input id="auth-password" name="password" type="password" minlength="8" autocomplete="${authMode === 'login' ? 'current-password' : 'new-password'}" required></div>
        ${authMode === 'register' ? `<div id="register-location" class="field-grid">
          <div class="field"><label for="auth-lat">Latitude (restaurants required)</label><input id="auth-lat" name="lat" type="number" step="any" min="-85" max="85" value="28.67"></div>
          <div class="field"><label for="auth-lng">Longitude (restaurants required)</label><input id="auth-lng" name="lng" type="number" step="any" min="-180" max="180" value="77.45"></div>
        </div>` : ''}
        <button class="button button-primary" type="submit">${authMode === 'login' ? 'Sign in' : 'Create account'}</button>
      </form>
    </section>
    <aside class="info-card">
      <div><p class="eyebrow">Built for the whole journey</p><h2>Fast dispatch. Clear updates. Better handoffs.</h2>
        <p>Customers get live order tracking, restaurants manage ready times, and riders receive nearby delivery offers.</p></div>
      <div><span class="info-number">5s</span><p>Rider location updates, with a fresh ETA along the way.</p></div>
    </aside>
  </div>`;
  const role = document.querySelector('#auth-role');
  if (role) role.addEventListener('change', () => {
    const locationFields = document.querySelector('#register-location');
    const restaurant = role.value === 'restaurant';
    locationFields.hidden = role.value === 'rider';
    document.querySelector('#auth-lat').required = restaurant;
    document.querySelector('#auth-lng').required = restaurant;
  });
}

function emptyState(message) {
  return `<div class="empty"><span class="empty-mark">—</span>${escapeHtml(message)}</div>`;
}

function renderCustomer() {
  const restaurantOptions = restaurants.length
    ? restaurants.map(r => `<option value="${escapeHtml(r.id)}">Restaurant ${escapeHtml(r.id.slice(0, 8))}</option>`).join('')
    : '<option value="">No restaurants registered yet</option>';
  const orderOptions = orders.map(o => `<option value="${escapeHtml(o.id)}">Order ${escapeHtml(o.id.slice(0, 8))} · ${escapeHtml(o.status)}</option>`).join('');
  return `<div class="dashboard-head"><div><span class="role-pill">Customer</span><h1>Your orders, at a glance.</h1><p>Place an order and follow its progress live.</p></div>
    <div class="head-actions"><button class="button button-outline" data-action="refresh">Refresh</button><button class="button button-dark" data-action="logout">Sign out</button></div></div>
    <div class="layout"><div class="stack">
      <section class="panel"><div class="panel-top"><div><h2><span class="panel-title"><span class="section-icon">＋</span>Place an order</span></h2><p class="panel-intro">Choose a restaurant and share a delivery point.</p></div></div>
        <form id="order-form" class="panel-form">
          <div class="field"><label for="restaurant-id">Restaurant</label><select id="restaurant-id" name="restaurant_id" required>${restaurantOptions}</select></div>
          <div class="field-grid three">
            <div class="field"><label for="order-total">Demo total (whole ₹)</label><input id="order-total" name="total" type="number" min="1" step="1" value="250" required></div>
            <div class="field"><label for="drop-lat">Drop latitude</label><input id="drop-lat" name="lat" type="number" min="-85" max="85" step="any" value="28.67" required></div>
            <div class="field"><label for="drop-lng">Drop longitude</label><input id="drop-lng" name="lng" type="number" min="-180" max="180" step="any" value="77.45" required></div>
          </div>
          <button class="button button-primary" type="submit" ${restaurants.length ? '' : 'disabled'}>Place order</button>
          <span class="notice-inline">Demo checkout only. Do not enter real payment details.</span>
        </form>
      </section>
      <section class="panel"><div class="panel-top"><div><h2><span class="panel-title"><span class="section-icon">◷</span>Recent orders</span></h2><p class="panel-intro">The latest 50 orders on your account.</p></div></div>
        <div class="order-list">${orders.length ? orders.map(o => orderCard(o, 'customer')).join('') : emptyState('Your orders will show up here.')}</div>
      </section>
    </div>
    <div class="stack">
      <section class="panel"><div class="panel-top"><div><h2><span class="panel-title"><span class="section-icon">?</span>Ask support</span></h2><p class="panel-intro">Get an answer based on your order data.</p></div></div>
        <form id="support-form" class="panel-form">
          <div class="field"><label for="support-question">What would you like to know?</label><textarea id="support-question" name="question" rows="3" maxlength="500" placeholder="Where is my order?" required></textarea></div>
          <div class="field"><label for="support-order">Order (optional)</label><select id="support-order" name="order_id"><option value="">Most recent order</option>${orderOptions}</select></div>
          <button class="button button-dark" type="submit">Ask support</button>
        </form><div id="support-answer"></div>
      </section>
      <section class="panel"><div class="panel-top"><div><h2><span class="panel-title"><span class="section-icon">i</span>Need a restaurant?</span></h2></div></div>
        <p class="panel-intro">Restaurant accounts appear here after they register. For this demo, each restaurant is identified by its short ID.</p>
      </section>
    </div></div>`;
}

function renderRestaurant() {
  const ordersHtml = orders.map(o => orderCard(o, 'restaurant')).join('');
  return `<div class="dashboard-head"><div><span class="role-pill">Restaurant</span><h1>Keep the kitchen moving.</h1><p>Accept paid orders and mark them ready for dispatch.</p></div>
    <div class="head-actions"><button class="button button-outline" data-action="refresh">Refresh</button><button class="button button-dark" data-action="logout">Sign out</button></div></div>
    <div class="layout"><div class="stack"><section class="panel"><div class="panel-top"><div><h2><span class="panel-title"><span class="section-icon">▤</span>Your orders</span></h2><p class="panel-intro">Only orders placed with your restaurant are shown.</p></div></div>
    <div class="order-list">${ordersHtml || emptyState('New customer orders will appear here.')}</div></section></div>
    <aside class="panel"><p class="eyebrow">Restaurant account</p><h2>Your restaurant ID</h2><p class="panel-intro">Customers select your restaurant from the list after signing in.</p>
    <div class="restaurant-id">${escapeHtml(session.id)}</div></aside></div>`;
}

function renderRider() {
  const offersHtml = offers.map(o => `<article class="offer-card"><div class="order-head"><div><h3>Nearby order ${escapeHtml(o.order_id.slice(0, 8))}</h3><div class="order-meta"><span>Offer expires ${escapeHtml(new Date(o.expires_at).toLocaleTimeString())}</span></div></div><span class="status-pill status-ready">OFFER</span></div>
    <div class="order-actions"><button class="button button-primary button-small" data-action="accept" data-offer="${escapeHtml(o.offer_id)}">Accept offer</button></div></article>`).join('');
  const coords = lastPoint ? `${lastPoint.lat.toFixed(5)}, ${lastPoint.lng.toFixed(5)}` : 'No location ping sent yet.';
  return `<div class="dashboard-head"><div><span class="role-pill">Rider</span><h1>Make every handoff count.</h1><p>Share your location to receive nearby delivery offers.</p></div>
    <div class="head-actions"><button class="button button-outline" data-action="refresh">Refresh</button><button class="button button-dark" data-action="logout">Sign out</button></div></div>
    <div class="layout"><div class="stack">
      <section class="panel"><div class="panel-top"><div><h2><span class="panel-title"><span class="section-icon">⌖</span>Your location</span></h2><p class="panel-intro">The app sends a location ping every five seconds.</p></div></div>
        <div class="location-box"><span class="dot ${locationTimer ? 'live' : ''}"></span><span>${locationTimer ? 'Sharing location. Last ping: ' : ''}${escapeHtml(coords)}</span></div>
        <div class="order-actions"><button class="button button-primary" data-action="${locationTimer ? 'stop-location' : 'start-location'}">${locationTimer ? 'Stop sharing' : 'Enable browser location'}</button>
        <button class="button button-outline" data-action="manual-ping">Send manual ping</button></div>
        <p class="notice-inline" style="margin-top:12px">Location access requires browser permission and HTTPS (Vercel provides HTTPS). Manual ping uses a demo location.</p>
      </section>
      <section class="panel"><div class="panel-top"><div><h2><span class="panel-title"><span class="section-icon">↗</span>Delivery offers</span></h2><p class="panel-intro">Accept before the 30-second offer expires.</p></div></div>
        <div class="offer-list">${offersHtml || emptyState('No open offers. Keep location sharing on.')}</div></section>
    </div>
    <div class="stack"><section class="panel"><div class="panel-top"><div><h2><span class="panel-title"><span class="section-icon">▤</span>Assigned deliveries</span></h2></div></div>
      <div class="order-list">${orders.length ? orders.map(o => orderCard(o, 'rider')).join('') : emptyState('Accepted deliveries will appear here.')}</div></section></div></div>`;
}

function renderAdmin() {
  const rows = delays.map(d => `<article class="order-card"><div class="order-head">
    <div><h3>Order ${escapeHtml(d.order_id.slice(0, 8))}</h3><div class="order-meta"><span>Reason: <strong>${escapeHtml(d.delay_reason.replaceAll('_', ' '))}</strong></span></div></div>
    ${statusPill(d.status)}</div></article>`).join('');
  return `<div class="dashboard-head"><div><span class="role-pill">Admin</span><h1>Operations at a glance.</h1><p>Review live orders and data-based delay classifications.</p></div>
    <div class="head-actions"><button class="button button-outline" data-action="refresh">Refresh</button><button class="button button-dark" data-action="logout">Sign out</button></div></div>
    <div class="layout"><div class="stack"><section class="panel"><div class="panel-top"><div><h2><span class="panel-title"><span class="section-icon">!</span>Orders needing attention</span></h2>
      <p class="panel-intro">Delay categories are calculated from order status and timestamps.</p></div></div>
      <div class="order-list">${rows || emptyState('No delayed active orders.')}</div></section></div>
      <section class="panel"><p class="eyebrow">Admin session</p><h2>Recent orders</h2><div class="order-list">${orders.length ? orders.map(o => orderCard(o, 'admin')).join('') : emptyState('No orders yet.')}</div></section></div>`;
}

function render() {
  if (!session) {
    renderAuth();
    return;
  }
  root.innerHTML = session.role === 'customer' ? renderCustomer()
    : session.role === 'restaurant' ? renderRestaurant()
      : session.role === 'admin' ? renderAdmin()
        : renderRider();
}

async function refreshDashboard(quiet = false) {
  if (!session) return;
  if (quiet && root.contains(document.activeElement) && ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
  try {
    const tasks = [request('/api/orders')];
    if (session.role === 'customer') tasks.push(request('/api/restaurants'));
    if (session.role === 'rider') tasks.push(request(`/api/riders/${encodeURIComponent(session.id)}/offers`));
    if (session.role === 'admin') tasks.push(request('/api/admin/delays'));
    const results = await Promise.all(tasks);
    orders = results[0].orders || [];
    if (session.role === 'customer') restaurants = results[1].restaurants || [];
    if (session.role === 'rider') offers = results[1].offers || [];
    if (session.role === 'admin') delays = results[1].delays || [];
    render();
    if (!quiet) showNotice('Workspace is up to date.', true);
  } catch (error) {
    if (!quiet) showNotice(error.message);
  }
}

function startPolling() {
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => refreshDashboard(true), 10000);
}

function closeTracking() {
  trackSource?.close();
  trackSource = undefined;
  document.querySelector('#track-panel').hidden = true;
}

function openTracking(orderId) {
  closeTracking();
  const panel = document.querySelector('#track-panel');
  const details = document.querySelector('#track-details');
  panel.hidden = false;
  details.textContent = 'Connecting to live order updates…';
  const url = `${apiBase()}/api/orders/${encodeURIComponent(orderId)}/track?token=${encodeURIComponent(session.token)}`;
  trackSource = new EventSource(url);
  for (const type of ['snapshot', 'status', 'location', 'payment']) {
    trackSource.addEventListener(type, event => {
      let data;
      try { data = JSON.parse(event.data); } catch { return; }
      const location = data.location || (data.lat != null ? { lat: data.lat, lng: data.lng } : null);
      details.textContent = [
        `Status: ${data.status || 'Updating'}`,
        `ETA: ${etaText(data.eta_seconds)}`,
        data.rider_id ? `Rider: ${data.rider_id}` : 'Rider: not assigned',
        location ? `Latest location: ${Number(location.lat).toFixed(5)}, ${Number(location.lng).toFixed(5)}` : 'Latest location: unavailable',
        `Update: ${new Date().toLocaleTimeString()}`,
      ].join('\n');
      if (type === 'status' || type === 'payment') refreshDashboard(true);
    });
  }
  trackSource.onerror = () => {
    if (!panel.hidden) details.textContent = 'Connection interrupted. The browser will try to reconnect.';
  };
}

async function pingLocation(point) {
  await request(`/api/riders/${encodeURIComponent(session.id)}/location`, {
    method: 'POST',
    body: { lat: point.lat, lng: point.lng },
  });
  lastPoint = point;
}

function startLocationSharing() {
  if (!navigator.geolocation) throw new Error('This browser does not support geolocation. Use a manual ping instead.');
  navigator.geolocation.getCurrentPosition(async position => {
    lastPoint = { lat: position.coords.latitude, lng: position.coords.longitude };
    try {
      await pingLocation(lastPoint);
      render();
      showNotice('Location sharing started.', true);
    } catch (error) {
      showNotice(error.message);
    }
  }, error => showNotice(`Location permission failed: ${error.message}`), { enableHighAccuracy: true, timeout: 10000 });
  locationWatch = navigator.geolocation.watchPosition(position => {
    lastPoint = { lat: position.coords.latitude, lng: position.coords.longitude };
  }, error => showNotice(`Location update failed: ${error.message}`), { enableHighAccuracy: true });
  locationTimer = setInterval(async () => {
    if (!lastPoint) return;
    try { await pingLocation(lastPoint); } catch (error) { showNotice(error.message); }
  }, 5000);
  render();
}

function stopLocationSharing() {
  if (locationWatch != null) navigator.geolocation.clearWatch(locationWatch);
  clearInterval(locationTimer);
  locationWatch = undefined;
  locationTimer = undefined;
  render();
}

function logout() {
  closeTracking();
  stopLocationSharing();
  clearInterval(refreshTimer);
  sessionStorage.removeItem(SESSION_KEY);
  session = undefined;
  orders = [];
  restaurants = [];
  offers = [];
  render();
  showNotice('You have signed out.', true);
}

document.querySelector('#api-form').addEventListener('submit', event => {
  event.preventDefault();
  const value = apiInput.value.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error();
  } catch {
    showNotice('Enter a valid http or https API base URL.');
    return;
  }
  localStorage.setItem(API_KEY, value);
  showNotice('API URL saved on this browser.', true);
  if (session) refreshDashboard();
});

document.addEventListener('click', async event => {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  try {
    if (action === 'auth-mode') {
      authMode = button.dataset.mode;
      render();
    } else if (action === 'logout') {
      logout();
    } else if (action === 'refresh') {
      await refreshDashboard();
    } else if (action === 'track') {
      openTracking(button.dataset.order);
    } else if (action === 'close-track') {
      closeTracking();
    } else if (action === 'status') {
      await request(`/api/orders/${encodeURIComponent(button.dataset.order)}/status`, {
        method: 'POST', body: { status: button.dataset.status },
      });
      showNotice(`Order updated to ${button.dataset.status}.`, true);
      await refreshDashboard(true);
    } else if (action === 'cancel') {
      await request(`/api/orders/${encodeURIComponent(button.dataset.order)}/status`, {
        method: 'POST', body: { status: 'CANCELLED' },
      });
      showNotice('Order cancelled.', true);
      await refreshDashboard(true);
    } else if (action === 'pay') {
      await request(`/api/orders/${encodeURIComponent(button.dataset.order)}/mock-payment`, { method: 'POST' });
      showNotice('Demo payment succeeded. The restaurant can now accept the order.', true);
      await refreshDashboard(true);
    } else if (action === 'accept') {
      await request(`/api/riders/${encodeURIComponent(session.id)}/offers/${encodeURIComponent(button.dataset.offer)}/accept`, {
        method: 'POST', body: {},
      });
      showNotice('Offer accepted. Head to the restaurant for pickup.', true);
      await refreshDashboard(true);
    } else if (action === 'start-location') {
      startLocationSharing();
    } else if (action === 'stop-location') {
      stopLocationSharing();
    } else if (action === 'manual-ping') {
      await pingLocation({ lat: 28.67 + (Math.random() - .5) * .002, lng: 77.45 + (Math.random() - .5) * .002 });
      showNotice('Manual location ping sent.', true);
      await refreshDashboard(true);
    }
  } catch (error) {
    showNotice(error.message);
  }
});

document.addEventListener('submit', async event => {
  const form = event.target;
  event.preventDefault();
  const values = Object.fromEntries(new FormData(form));
  try {
    if (form.id === 'auth-form') {
      const register = authMode === 'register';
      const role = values.role;
      const body = { email: values.email, password: values.password };
      if (register) {
        body.role = role;
        if (role !== 'rider') {
          body.lat = Number(values.lat);
          body.lng = Number(values.lng);
        }
      }
      const result = await request(`/api/auth/${register ? 'register' : 'login'}`, { method: 'POST', body });
      session = { id: result.id, token: result.token, role: result.role || role };
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
      showNotice('Signed in successfully.', true);
      render();
      startPolling();
      await refreshDashboard(true);
    } else if (form.id === 'order-form') {
      const restaurant = values.restaurant_id;
      if (!restaurant) throw new Error('Choose a restaurant before placing an order.');
      await request('/api/orders', {
        method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() },
        body: {
          restaurant_id: restaurant,
          total: Number(values.total),
          delivery_location: { lat: Number(values.lat), lng: Number(values.lng) },
        },
      });
      showNotice('Order placed. Use Demo pay to simulate a signed payment event.', true);
      await refreshDashboard(true);
    } else if (form.id === 'support-form') {
      const result = await request('/api/support/ask', {
        method: 'POST',
        body: { question: values.question, ...(values.order_id && { order_id: values.order_id }) },
      });
      const answer = document.querySelector('#support-answer');
      answer.className = 'support-answer';
      answer.textContent = result.answer;
    }
  } catch (error) {
    showNotice(error.message);
  }
});

document.querySelector('#track-panel').addEventListener('click', event => {
  if (event.target.closest('[data-action="close-track"]')) closeTracking();
});

render();
if (session) {
  startPolling();
  refreshDashboard();
}
