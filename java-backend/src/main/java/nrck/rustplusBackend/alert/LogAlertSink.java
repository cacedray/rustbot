package nrck.rustplusBackend.alert;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

/**
 * The sink that is always on: write the alert to the log, loudly and in a shape
 * that is trivially greppable ({@code ALERT [CRITICAL] key - title}).
 *
 * <p>It is not a substitute for a real channel — a log nobody is looking at is
 * exactly the failure mode that let FCM delivery stay dead for two days. What it
 * does guarantee is that every alert exists <i>somewhere</i> even before a
 * destination is chosen: it lands in the console ring, so it shows up in the
 * admin panel's console viewer, next to the events that caused it.
 */
@Component
public class LogAlertSink implements AlertSink {

    private static final Logger log = LoggerFactory.getLogger("rustbot.alerts");

    @Override
    public String name() {
        return "log";
    }

    @Override
    public void deliver(Alert alert) {
        String line = "ALERT " + alert.oneLine();
        if (alert.resolved() || alert.severity() == Alert.Severity.INFO) {
            log.info(line);
        } else if (alert.severity() == Alert.Severity.WARNING) {
            log.warn(line);
        } else {
            log.error(line);
        }
    }
}
