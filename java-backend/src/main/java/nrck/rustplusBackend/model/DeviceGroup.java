package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

import java.util.ArrayList;
import java.util.List;

/**
 * A named set of smart devices toggled together (!newgroup / !groupadd /
 * !togglegroup). The group remembers ITS OWN on/off state: toggling flips the
 * group state and SETS every member to it — it does not flip members
 * individually. Stored per bot (RustPlusBot.deviceGroups); the node-bot owns
 * the logic and pushes the whole map.
 */
@Data
@AllArgsConstructor
@NoArgsConstructor
public class DeviceGroup {

    List<String> devices = new ArrayList<>();
    boolean on;
}
