/* Courier Daily Cash & Delivery Summary widget */
async function loadCourierCashSummary(containerId) {
  const el = document.getElementById(containerId);
  if (!el) return;
  try {
    const s = await api('/api/orders/courier/summary');
    el.innerHTML = `
      <div class="studio-card" style="background:linear-gradient(135deg,#F8F3FF,#FFF);border-color:#DFC7FF;">
        <div class="studio-card-head" style="margin-bottom:10px;">
          <div>
            <div class="studio-card-title">🛵 ${t('courier_cash_title')}</div>
            <div class="studio-card-sub">${escapeHtml(s.courier_name || '')} · ${escapeHtml(s.date)}</div>
          </div>
        </div>
        <div class="seller-kpis">
          <div class="seller-kpi accent">
            <div class="label">${t('courier_cash_collected')}</div>
            <div class="value">${money(s.cash_collected_today)}</div>
            <div class="sub">${t('courier_delivered')}: ${s.delivered_today_count} ta</div>
          </div>
          <div class="seller-kpi">
            <div class="label">${t('courier_cash_expected')}</div>
            <div class="value">${money(s.cash_expected_active)}</div>
            <div class="sub">${t('courier_active')}: ${s.active_assigned_count} ta</div>
          </div>
        </div>
      </div>
    `;
  } catch (e) {
    el.innerHTML = '';
  }
}
