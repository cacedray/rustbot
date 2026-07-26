package nrck.rustplusBackend.service;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.LoggerContext;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.classic.spi.IThrowableProxy;
import ch.qos.logback.classic.spi.ThrowableProxyUtil;
import ch.qos.logback.core.AppenderBase;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;

/**
 * In-memory tail of this process's log stream, for the admin panel's console
 * viewer. Registers itself as a Logback appender on the ROOT logger at
 * construction, so it sees exactly what the console appender (and therefore
 * `docker logs`) sees — without touching the logging config.
 *
 * <p>A bounded ring, not a file: the container's json-file logs already persist
 * with rotation; this exists so an admin can watch the tail live from the web
 * UI without shell access.
 */
@Component
public class ConsoleLogBuffer extends AppenderBase<ILoggingEvent> {

    static final int CAPACITY = 1000;
    // One pathological line (a giant stack trace) must not bloat every poll.
    static final int MAX_LINE_CHARS = 4000;
    static final int MAX_STACK_CHARS = 1500;

    private final ArrayDeque<Map<String, Object>> entries = new ArrayDeque<>(CAPACITY);
    // Cumulative since process start — the "are there errors?" overview number,
    // independent of how much of the tail the ring still holds.
    private final AtomicLong errorTotal = new AtomicLong();
    private final AtomicLong warnTotal = new AtomicLong();

    public ConsoleLogBuffer() {
        // Spring Boot's default logging IS Logback; if that ever changes this
        // fails soft (viewer shows nothing) rather than failing the boot.
        if (LoggerFactory.getILoggerFactory() instanceof LoggerContext context) {
            setContext(context);
            setName("adminConsoleBuffer");
            start();
            context.getLogger(Logger.ROOT_LOGGER_NAME).addAppender(this);
        }
    }

    @Override
    protected void append(ILoggingEvent event) {
        Level level = event.getLevel();
        if (level.isGreaterOrEqual(Level.ERROR)) errorTotal.incrementAndGet();
        else if (level.isGreaterOrEqual(Level.WARN)) warnTotal.incrementAndGet();

        String logger = event.getLoggerName();
        int lastDot = logger.lastIndexOf('.');
        if (lastDot >= 0) logger = logger.substring(lastDot + 1);

        StringBuilder text = new StringBuilder(logger).append(" - ").append(event.getFormattedMessage());
        IThrowableProxy throwable = event.getThrowableProxy();
        if (throwable != null) {
            String stack = ThrowableProxyUtil.asString(throwable);
            if (stack.length() > MAX_STACK_CHARS) stack = stack.substring(0, MAX_STACK_CHARS) + " …[truncated]";
            text.append('\n').append(stack);
        }
        String line = text.length() > MAX_LINE_CHARS
                ? text.substring(0, MAX_LINE_CHARS) + " …[truncated]"
                : text.toString();

        Map<String, Object> entry = new LinkedHashMap<>();
        entry.put("ts", event.getTimeStamp());
        entry.put("level", level.toString().toLowerCase());
        entry.put("text", line);
        synchronized (entries) {
            if (entries.size() >= CAPACITY) entries.pollFirst();
            entries.addLast(entry);
        }
    }

    /** Last {@code lines} entries plus the cumulative error/warn totals. */
    public Map<String, Object> snapshot(int lines) {
        int n = Math.max(1, Math.min(lines, CAPACITY));
        List<Map<String, Object>> tail;
        synchronized (entries) {
            tail = new ArrayList<>(entries);
        }
        if (tail.size() > n) tail = tail.subList(tail.size() - n, tail.size());

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("available", true);
        out.put("source", "backend");
        out.put("lines", new ArrayList<>(tail));
        out.put("counts", Map.of("error", errorTotal.get(), "warn", warnTotal.get()));
        return out;
    }
}
