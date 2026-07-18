package nrck.rustplusBackend.model;

import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;
import org.springframework.data.annotation.Id;
import org.springframework.data.mongodb.core.index.CompoundIndex;
import org.springframework.data.mongodb.core.index.Indexed;
import org.springframework.data.mongodb.core.mapping.Document;

import java.util.Date;

// One line of a bot's chat transcript (admin panel log): in-game team chat,
// bot replies, Discord-typed messages and presence notices. Written only by
// the node-bot service account; read only through the admin API.
// TTL-indexed on expiresAt = start of the NEXT calendar month, so the previous
// month's rows drop shortly after midnight UTC on the 1st — no cron needed.
@Setter @Getter
@AllArgsConstructor
@NoArgsConstructor
// _id is part of the index so the (createdAt desc, _id desc) read sort is fully
// index-satisfied — without it Mongo falls back to an in-memory SORT of the
// bot's whole month per page request (and hard-fails past the 32MB sort cap).
@Document(collection = "chat_logs")
@CompoundIndex(name = "botId_createdAt_id_idx", def = "{'botId': 1, 'createdAt': -1, '_id': -1}")
public class ChatLog {

    @Id
    String id;

    String botId;

    // player | bot | discord | system
    String kind;

    // Player name / Discord username; null for bot and system rows.
    String sender;

    // Player rows only.
    String steamId;

    String message;

    Date createdAt;

    @Indexed(expireAfter = "0")
    private Date expiresAt;
}
