package nrck.rustplusBackend;

import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.EnableScheduling;

/**
 * Turns on Spring's {@code @Scheduled}. Added 2026-11-07 for the weekly Rust+
 * token refresh ({@code RustPlusTokenRefresher}), the first {@code @Scheduled}
 * method in this application.
 *
 * <p>The monitors that existed before it (HealthMonitor, the visit-log
 * housekeeping) keep their own daemon executors on purpose and are unaffected:
 * Spring's scheduler is a single thread, and a monitor that something else
 * scheduled can starve is not a monitor.
 */
@Configuration
@EnableScheduling
public class SchedulingConfig {
}
