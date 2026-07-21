package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

import java.util.HashMap;

/**
 * A map-placed player group on the live dashboard: a world position plus the
 * BattleMetrics players assigned to it (playerId -> last-known name). The
 * group's name is the key of RustPlusBot.trackedGroups (grid-cell naming,
 * e.g. "F5"). The node-bot owns the logic (placement validation, BM lookups,
 * online flags) and pushes the whole map on every change — online status is
 * runtime-only and never stored here.
 */
@Data
@AllArgsConstructor
@NoArgsConstructor
public class TrackedGroup {

    double x;
    double y;
    HashMap<String, String> members = new HashMap<>();
}
