import React, { useEffect, useState } from "react";
import { TOKEN } from "../../types";
import { VendyDetail, getVendyDetail } from "../../services/dashboardService";

// Sell-order panel for clicked vendy markers, top-left over the map. One shop
// (marker click) or a whole stack (cluster click) — the stack renders every
// shop as its own section in the scrollable body. Orders are fetched on
// demand (they're stripped from the 2s snapshot); a 404 means the marker id
// was re-keyed by a server restart — reopening from the fresh marker works.

interface ShopRef {
  id: number;
  gridLabel: string | null;
}

interface VendyPanelProps {
  botId: string;
  token: TOKEN;
  shops: ShopRef[];
  onClose: () => void;
}

const orderRows = (detail: VendyDetail) =>
  detail.sellOrders.length === 0 ? (
    <p className="lv-map-panel-note">nothing listed</p>
  ) : (
    detail.sellOrders.map((o, i) => (
      <div key={i} className={`lv-vendy-order${o.amountInStock > 0 ? "" : " out"}`}>
        <div className="lv-vendy-item">
          {o.itemName}
          {o.itemIsBlueprint ? " (BP)" : ""}
          {o.quantity > 1 ? ` ×${o.quantity}` : ""}
        </div>
        <div className="lv-vendy-price">
          {o.costPerItem} {o.currencyName}
          {o.currencyIsBlueprint ? " (BP)" : ""}
        </div>
        <div className="lv-vendy-stock">{o.amountInStock > 0 ? `${o.amountInStock}` : "—"}</div>
      </div>
    ))
  );

const VendyPanel: React.FC<VendyPanelProps> = ({ botId, token, shops, onClose }) => {
  const [details, setDetails] = useState<Record<number, VendyDetail | "gone"> | null>(null);

  // Keyed on the id set, NOT the array identity — the parent rebuilds `shops`
  // with every 2s snapshot render and the panel must not refetch each tick.
  const idKey = shops.map((s) => s.id).join(",");
  useEffect(() => {
    let live = true;
    setDetails(null);
    Promise.all(
      shops.map((s) =>
        getVendyDetail(botId, s.id, token).then((d) => [s.id, d === null ? "gone" : d] as const),
      ),
    ).then((entries) => {
      if (live) setDetails(Object.fromEntries(entries));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, token, idKey]);

  const single = shops.length === 1;
  const singleDetail = single && details ? details[shops[0].id] : null;
  const title = single
    ? singleDetail && singleDetail !== "gone" && singleDetail.name
      ? singleDetail.name
      : "Vending machine"
    : `${shops.length} shops`;

  return (
    <div className="lv-map-panel">
      <div className="lv-map-panel-head">
        <span className="lv-map-panel-title" title={title}>
          {title}
        </span>
        {single && shops[0].gridLabel && (
          <span className="lv-map-panel-sub">{shops[0].gridLabel}</span>
        )}
        <button type="button" className="lv-map-panel-close" aria-label="close" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="lv-map-panel-body">
        {!details ? (
          <p className="lv-map-panel-note">loading listing…</p>
        ) : single ? (
          singleDetail === "gone" || !singleDetail ? (
            <p className="lv-map-panel-note">listing unavailable — reopen from the map</p>
          ) : (
            orderRows(singleDetail)
          )
        ) : (
          shops.map((s) => {
            const d = details[s.id];
            return (
              <div key={s.id} className="lv-vendy-shop">
                <div className="lv-vendy-shop-head">
                  <span className="lv-vendy-shop-name">
                    {d && d !== "gone" && d.name ? d.name : "Vending machine"}
                  </span>
                  {s.gridLabel && <span className="lv-map-panel-sub">{s.gridLabel}</span>}
                </div>
                {!d || d === "gone" ? (
                  <p className="lv-map-panel-note">listing unavailable</p>
                ) : (
                  orderRows(d)
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

export default VendyPanel;
