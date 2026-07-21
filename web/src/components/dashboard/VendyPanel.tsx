import React, { useEffect, useState } from "react";
import { TOKEN } from "../../types";
import { VendyDetail, getVendyDetail } from "../../services/dashboardService";

// Sell-order panel for a clicked vendy marker, top-left over the map. The
// orders are fetched on demand (they're stripped from the 2s snapshot); a 404
// means the marker id was re-keyed by a server restart — reopening from the
// freshly pushed marker works again.

interface VendyPanelProps {
  botId: string;
  token: TOKEN;
  markerId: number;
  gridLabel: string | null;
  onClose: () => void;
}

const VendyPanel: React.FC<VendyPanelProps> = ({ botId, token, markerId, gridLabel, onClose }) => {
  const [detail, setDetail] = useState<VendyDetail | "gone" | "loading">("loading");

  useEffect(() => {
    let live = true;
    setDetail("loading");
    getVendyDetail(botId, markerId, token).then((d) => {
      if (live) setDetail(d === null ? "gone" : d);
    });
    return () => {
      live = false;
    };
  }, [botId, markerId, token]);

  const title =
    detail !== "loading" && detail !== "gone" && detail.name ? detail.name : "Vending machine";

  return (
    <div className="lv-map-panel">
      <div className="lv-map-panel-head">
        <span className="lv-map-panel-title" title={title}>
          {title}
        </span>
        {gridLabel && <span className="lv-map-panel-sub">{gridLabel}</span>}
        <button type="button" className="lv-map-panel-close" aria-label="close" onClick={onClose}>
          ×
        </button>
      </div>
      <div className="lv-map-panel-body">
        {detail === "loading" ? (
          <p className="lv-map-panel-note">loading listing…</p>
        ) : detail === "gone" ? (
          <p className="lv-map-panel-note">listing unavailable — reopen from the map</p>
        ) : detail.sellOrders.length === 0 ? (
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
        )}
      </div>
    </div>
  );
};

export default VendyPanel;
