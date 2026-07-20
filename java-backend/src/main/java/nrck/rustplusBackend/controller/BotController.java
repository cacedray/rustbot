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
        Object entityId = body.get("entityId");
        if (entityId == null) return ResponseEntity.badRequest().build();
        return rustplusService.dashboardToggle(authentication, botId,
                String.valueOf(entityId), Boolean.TRUE.equals(body.get("value")));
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

    @PostMapping("/setTeamTimes")
    public ResponseEntity<?> setTeamTimes(Authentication authentication, @RequestParam String botId, @RequestParam boolean enabled) {
        return rustplusService.setTeamTimes(authentication, botId, enabled);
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
    public ResponseEntity<?> getIdByServerIpAndUserId(Authentication authentication, @RequestParam String serverIp, @RequestParam String userId) {
        return rustplusService.getIdByServerIpAndUserId(authentication, serverIp, userId);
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
