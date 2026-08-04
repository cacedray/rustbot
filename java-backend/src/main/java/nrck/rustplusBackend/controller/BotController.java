package nrck.rustplusBackend.controller;

import nrck.rustplusBackend.model.ChatLogRequest;
import nrck.rustplusBackend.model.RustDevice;
import nrck.rustplusBackend.model.RustPlusBot;
import nrck.rustplusBackend.model.ServerNameRequest;
import nrck.rustplusBackend.model.UserListResponse;
import nrck.rustplusBackend.service.ChatLogService;
import nrck.rustplusBackend.service.RustPlusService;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/bots")
public class BotController {

    private final RustPlusService rustplusService;
    private final ChatLogService chatLogService;

    public BotController(RustPlusService rustplusService, ChatLogService chatLogService) {
        this.rustplusService = rustplusService;
        this.chatLogService = chatLogService;
    }

    @GetMapping("/me")
    public ResponseEntity<?> me(Authentication authentication) {
        return ResponseEntity.ok("" + authentication.getPrincipal());
    }

    // What this account may have: {maxBots, maxRunningBots}. The dashboard header
    // shows "2 of 4 running" against the second one.
    @GetMapping("/limits")
    public ResponseEntity<?> limits(Authentication authentication) {
        return rustplusService.getLimits(authentication);
    }

    @GetMapping("/getAll")
    public ResponseEntity<?> all(Authentication authentication) {
        return rustplusService.getAll(authentication);
    }

    @PostMapping("/new")
    public ResponseEntity<?> newBot(Authentication authentication, @RequestBody RustPlusBot bot) {
        return rustplusService.createNewBot(authentication, bot);
    }

    @PostMapping("/newFromFCM")
    public ResponseEntity<?> newFromFCM(Authentication authentication, @RequestBody RustPlusBot bot, @RequestParam String userId) {
        return rustplusService.createNewBot(authentication, bot, userId);
    }

    @PostMapping("/start")
    public ResponseEntity<?> startBot(Authentication authentication, @RequestParam String botId) {
        return rustplusService.startBot(authentication, botId);
    }

    @PostMapping("/stop")
    public ResponseEntity<?> stopBot(Authentication authentication, @RequestParam String botId) {
        return rustplusService.stopBot(authentication, botId);
    }

    @PostMapping("/delete")
    public ResponseEntity<?> deleteBot(Authentication authentication, @RequestParam String botId) {
        return rustplusService.deleteBot(authentication, botId);
    }

    @GetMapping("/user")
    public ResponseEntity<UserListResponse> getUser(Authentication authentication, @RequestParam String botId) {
        return rustplusService.getUserIdsForBot(authentication, botId);
    }

    // Live-dashboard map data (the per-tick snapshot travels over /ws only).
    @GetMapping("/dashboard/mapMeta")
    public ResponseEntity<String> dashboardMapMeta(Authentication authentication, @RequestParam String botId) {
        return rustplusService.dashboardMapMeta(authentication, botId);
    }

    // Live-dashboard actions: smart-switch toggle + team-chat send.
    @PostMapping("/dashboard/toggle")
    public ResponseEntity<String> dashboardToggle(Authentication authentication, @RequestParam String botId,
                                                  @RequestBody java.util.Map<String, Object> body) {
        boolean value = Boolean.TRUE.equals(body.get("value"));
        // A device group flips as ONE unit on the node side, so it takes its own
        // route rather than being expanded into per-member toggles here.
        Object groupName = body.get("groupName");
        if (groupName != null) {
            return rustplusService.dashboardToggleGroup(authentication, botId,
                    String.valueOf(groupName), value);
        }
        Object entityId = body.get("entityId");
        if (entityId == null) return ResponseEntity.badRequest().build();
        return rustplusService.dashboardToggle(authentication, botId,
                String.valueOf(entityId), value);
    }

    @PostMapping("/dashboard/say")
    public ResponseEntity<String> dashboardSay(Authentication authentication, @RequestParam String botId,
                                               @RequestBody java.util.Map<String, Object> body) {
        Object message = body.get("message");
        return rustplusService.dashboardSay(authentication, botId,
                message == null ? null : String.valueOf(message));
    }

    @GetMapping("/dashboard/mapImage")
    public ResponseEntity<byte[]> dashboardMapImage(Authentication authentication, @RequestParam String botId,
                                                    @RequestHeader(value = "If-None-Match", required = false) String ifNoneMatch) {
        return rustplusService.dashboardMapImage(authentication, botId, ifNoneMatch);
    }

    // A RustMaps content-CDN overlay (node-spawn heatmap etc.) for the live map,
    // proxied+cached node-side (one BM call + one CDN GET per wipe).
    @GetMapping("/dashboard/rustmapsLayer")
    public ResponseEntity<byte[]> dashboardRustmapsLayer(Authentication authentication, @RequestParam String botId,
                                                         @RequestParam String layer,
                                                         @RequestHeader(value = "If-None-Match", required = false) String ifNoneMatch) {
        return rustplusService.dashboardRustmapsLayer(authentication, botId, layer, ifNoneMatch);
    }

    // Water wells + god rocks for the live map. Neither Rust+ nor BattleMetrics
    // carries their positions, so the node resolves them from the RustMaps v4 API
    // and caches by mapid; 404 = no key configured or not resolvable yet.
    @GetMapping("/dashboard/rustmapsMonuments")
    public ResponseEntity<byte[]> dashboardRustmapsMonuments(Authentication authentication, @RequestParam String botId,
                                                             @RequestHeader(value = "If-None-Match", required = false) String ifNoneMatch) {
        return rustplusService.dashboardRustmapsMonuments(authentication, botId, ifNoneMatch);
    }

    // The rustmaps.com link for this server's current map (the button under the
    // live map). Replaces the two overlay routes above in practice: this stack no
    // longer fetches anything FROM rustmaps.com, so those two now always 404 and
    // this one links out instead. Costs no RustMaps request either — the map id
    // comes out of the BattleMetrics payload node-bot already has.
    @GetMapping("/dashboard/rustmapsUrl")
    public ResponseEntity<byte[]> dashboardRustmapsUrl(Authentication authentication, @RequestParam String botId,
                                                       @RequestHeader(value = "If-None-Match", required = false) String ifNoneMatch) {
        return rustplusService.dashboardRustmapsUrl(authentication, botId, ifNoneMatch);
    }

    // One vending machine's sell orders (map panel click); 404 = marker gone.
    @GetMapping("/dashboard/vendyDetail")
    public ResponseEntity<String> dashboardVendyDetail(Authentication authentication, @RequestParam String botId,
                                                       @RequestParam String markerId) {
        return rustplusService.dashboardVendyDetail(authentication, botId, markerId);
    }

    // Map-group actions — proxied to the node-bot (owns the group logic +
    // every BattleMetrics lookup, via bm-gateway).
    @PostMapping("/dashboard/addGroup")
    public ResponseEntity<String> dashboardAddGroup(Authentication authentication, @RequestParam String botId,
                                                    @RequestBody java.util.Map<String, Object> body) {
        Object x = body.get("x");
        Object y = body.get("y");
        if (!(x instanceof Number) || !(y instanceof Number)) return ResponseEntity.badRequest().build();
        return rustplusService.dashboardAddGroup(authentication, botId,
                ((Number) x).doubleValue(), ((Number) y).doubleValue());
    }

    @PostMapping("/dashboard/deleteGroup")
    public ResponseEntity<String> dashboardDeleteGroup(Authentication authentication, @RequestParam String botId,
                                                       @RequestBody java.util.Map<String, Object> body) {
        Object name = body.get("name");
        if (name == null) return ResponseEntity.badRequest().build();
        return rustplusService.dashboardDeleteGroup(authentication, botId, String.valueOf(name));
    }

    @PostMapping("/dashboard/addGroupMember")
    public ResponseEntity<String> dashboardAddGroupMember(Authentication authentication, @RequestParam String botId,
                                                          @RequestBody java.util.Map<String, Object> body) {
        Object name = body.get("name");
        Object query = body.get("query");
        if (name == null || query == null) return ResponseEntity.badRequest().build();
        return rustplusService.dashboardAddGroupMember(authentication, botId,
                String.valueOf(name), String.valueOf(query));
    }

    // Remove a flat !track'd player (tracked panel X) — proxied like the
    // group actions; the node-bot owns the tracker state.
    @PostMapping("/dashboard/untrackPlayer")
    public ResponseEntity<String> dashboardUntrackPlayer(Authentication authentication, @RequestParam String botId,
                                                         @RequestBody java.util.Map<String, Object> body) {
        Object bmId = body.get("bmId");
        if (bmId == null) return ResponseEntity.badRequest().build();
        return rustplusService.dashboardUntrackPlayer(authentication, botId, String.valueOf(bmId));
    }

    @PostMapping("/dashboard/removeGroupMember")
    public ResponseEntity<String> dashboardRemoveGroupMember(Authentication authentication, @RequestParam String botId,
                                                             @RequestBody java.util.Map<String, Object> body) {
        Object name = body.get("name");
        Object bmId = body.get("bmId");
        if (name == null || bmId == null) return ResponseEntity.badRequest().build();
        return rustplusService.dashboardRemoveGroupMember(authentication, botId,
                String.valueOf(name), String.valueOf(bmId));
    }

    // Rust+ camera PoC (/camtest). Its own namespace rather than /dashboard/**,
    // because it is deliberately not part of the dashboard yet — see the node-bot's
    // gm/CameraHub.js. Access is the same owner/shared/admin check as everything else.
    @PostMapping("/camera/subscribe")
    public ResponseEntity<String> cameraSubscribe(Authentication authentication, @RequestParam String botId,
                                                  @RequestBody java.util.Map<String, Object> body) {
        Object cameraId = body.get("cameraId");
        if (cameraId == null) return ResponseEntity.badRequest().build();
        return rustplusService.cameraSubscribe(authentication, botId, String.valueOf(cameraId));
    }

    @PostMapping("/camera/input")
    public ResponseEntity<String> cameraInput(Authentication authentication, @RequestParam String botId,
                                              @RequestBody java.util.Map<String, Object> body) {
        return rustplusService.cameraInput(authentication, botId, body);
    }

    @PostMapping("/camera/unsubscribe")
    public ResponseEntity<String> cameraUnsubscribe(Authentication authentication, @RequestParam String botId) {
        return rustplusService.cameraUnsubscribe(authentication, botId);
    }

    @GetMapping("/camera/status")
    public ResponseEntity<String> cameraStatus(Authentication authentication, @RequestParam String botId) {
        return rustplusService.cameraStatus(authentication, botId);
    }

    // The reconstructed frame, polled by the page. Never cached anywhere on the way.
    @GetMapping("/camera/frame")
    public ResponseEntity<byte[]> cameraFrame(Authentication authentication, @RequestParam String botId) {
        return rustplusService.cameraFrame(authentication, botId);
    }

    @PostMapping("/addDevice")
    public ResponseEntity<?> addDevice(Authentication authentication, @RequestParam String botId, @RequestBody RustDevice device) {
        return rustplusService.addDevice(authentication, botId, device);
    }

    @GetMapping("/getDevices")
    public ResponseEntity<?> getDevices(Authentication authentication, @RequestParam String botId) {
        return rustplusService.getDevices(authentication, botId);
    }

    @PostMapping("/removeDevice")
    public ResponseEntity<?> removeDevice(Authentication authentication, @RequestParam String botId, @RequestParam String deviceId) {
        return rustplusService.removeDevice(authentication, botId, deviceId);
    }

    @PostMapping("/clearDevices")
    public ResponseEntity<?> clearDevices(Authentication authentication, @RequestParam String botId) {
        return rustplusService.clearDevices(authentication, botId);
    }

    @GetMapping("/getWipeState")
    public ResponseEntity<?> getWipeState(Authentication authentication, @RequestParam String botId) {
        return rustplusService.getWipeState(authentication, botId);
    }

    @PostMapping("/setWipeState")
    public ResponseEntity<?> setWipeState(Authentication authentication, @RequestParam String botId, @RequestBody java.util.HashMap<String, String> wipeState) {
        return rustplusService.setWipeState(authentication, botId, wipeState);
    }

    @GetMapping("/getDeviceGroups")
    public ResponseEntity<?> getDeviceGroups(Authentication authentication, @RequestParam String botId) {
        return rustplusService.getDeviceGroups(authentication, botId);
    }

    @PostMapping("/setDeviceGroups")
    public ResponseEntity<?> setDeviceGroups(Authentication authentication, @RequestParam String botId, @RequestBody java.util.HashMap<String, nrck.rustplusBackend.model.DeviceGroup> deviceGroups) {
        return rustplusService.setDeviceGroups(authentication, botId, deviceGroups);
    }

    @GetMapping("/getTrackedPlayers")
    public ResponseEntity<?> getTrackedPlayers(Authentication authentication, @RequestParam String botId) {
        return rustplusService.getTrackedPlayers(authentication, botId);
    }

    @PostMapping("/setTrackedPlayers")
    public ResponseEntity<?> setTrackedPlayers(Authentication authentication, @RequestParam String botId, @RequestBody java.util.HashMap<String, String> trackedPlayers) {
        return rustplusService.setTrackedPlayers(authentication, botId, trackedPlayers);
    }

    // Persisted !watch list — same proxy contract as trackedPlayers.
    @GetMapping("/getWatchedItems")
    public ResponseEntity<?> getWatchedItems(Authentication authentication, @RequestParam String botId) {
        return rustplusService.getWatchedItems(authentication, botId);
    }

    @PostMapping("/setWatchedItems")
    public ResponseEntity<?> setWatchedItems(Authentication authentication, @RequestParam String botId, @RequestBody java.util.HashMap<String, String> watchedItems) {
        return rustplusService.setWatchedItems(authentication, botId, watchedItems);
    }

    @GetMapping("/getTrackedGroups")
    public ResponseEntity<?> getTrackedGroups(Authentication authentication, @RequestParam String botId) {
        return rustplusService.getTrackedGroups(authentication, botId);
    }

    @PostMapping("/setTrackedGroups")
    public ResponseEntity<?> setTrackedGroups(Authentication authentication, @RequestParam String botId, @RequestBody java.util.HashMap<String, nrck.rustplusBackend.model.TrackedGroup> trackedGroups) {
        return rustplusService.setTrackedGroups(authentication, botId, trackedGroups);
    }

    @PostMapping("/setTeamTimes")
    public ResponseEntity<?> setTeamTimes(Authentication authentication, @RequestParam String botId, @RequestParam boolean enabled) {
        return rustplusService.setTeamTimes(authentication, botId, enabled);
    }

    // Hibernation clock push from the node-bot (epoch ms of the last teammate
    // seen online) — see RustPlusBot.lastTeamOnlineAt.
    @PostMapping("/setLastTeamOnline")
    public ResponseEntity<?> setLastTeamOnline(Authentication authentication, @RequestParam String botId, @RequestParam long at) {
        return rustplusService.setLastTeamOnline(authentication, botId, at);
    }

    // Per-member last-online map push from the node-bot (steamId -> epoch ms)
    // — full-set replace like trackedPlayers; see RustPlusBot.teamLastOnline.
    @PostMapping("/setTeamLastOnline")
    public ResponseEntity<?> setTeamLastOnline(Authentication authentication, @RequestParam String botId, @RequestBody java.util.HashMap<String, Long> teamLastOnline) {
        return rustplusService.setTeamLastOnline(authentication, botId, teamLastOnline);
    }

    @PostMapping("/updateName")
    public ResponseEntity<?> updateName(Authentication authentication, @RequestParam String botId, @RequestBody ServerNameRequest rq) {
        return rustplusService.updateServerName(authentication, botId, rq.getServername());
    }

    // Chat-transcript append for the admin log — node-bot service account only
    // (enforced in ChatLogService).
    @PostMapping("/chatLog")
    public ResponseEntity<String> chatLog(Authentication authentication, @RequestParam String botId, @RequestBody ChatLogRequest entry) {
        return chatLogService.append(authentication, botId, entry);
    }

    @GetMapping("/getIdByServerAndUserId")
    public ResponseEntity<?> getIdByServerIpAndUserId(Authentication authentication, @RequestParam String serverIp,
                                                      @RequestParam(required = false) String serverPort,
                                                      @RequestParam String userId) {
        return rustplusService.getIdByServerIpAndUserId(authentication, serverIp, serverPort, userId);
    }

    @PostMapping("/addDiscordChannel")
    public ResponseEntity<String> addDiscordChannel(Authentication authentication, @RequestParam String botId, @RequestParam String discordChannelId) {
        return rustplusService.addDiscordChannel(authentication, botId, discordChannelId);
    }

    @PostMapping("/addUser")
    public ResponseEntity<?> addUserToBot(
            Authentication authentication,
            @RequestParam String botId,
            @RequestParam String username
    ) {
        return rustplusService.addUserToBot(authentication, botId, username);
    }

    @PostMapping("removeUser")
    public ResponseEntity<?> deleteUserFromBot(
            Authentication authentication,
            @RequestParam String botId,
            @RequestParam String username
    ) {
        return rustplusService.removeUserFromBot(authentication, botId, username);
    }

}
