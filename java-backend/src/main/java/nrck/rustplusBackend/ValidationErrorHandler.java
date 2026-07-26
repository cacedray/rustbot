package nrck.rustplusBackend;

import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.validation.FieldError;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

/**
 * Turns a failed {@code @Valid} body into a 400 carrying one human-readable
 * sentence, instead of Spring's default error object.
 *
 * <p>The SPA renders whatever string the backend returns straight into the form
 * (that is how a mistyped password ended up showing the literal text "pw"), so
 * the message a constraint declares is the message a user reads. Only the first
 * violation is reported — listing every broken rule at once reads as noise on a
 * two-field form.
 */
@RestControllerAdvice
public class ValidationErrorHandler {

    @ExceptionHandler(MethodArgumentNotValidException.class)
    public ResponseEntity<String> onInvalidBody(MethodArgumentNotValidException ex) {
        String message = ex.getBindingResult().getFieldErrors().stream()
                .map(FieldError::getDefaultMessage)
                .filter(m -> m != null && !m.isBlank())
                .findFirst()
                .orElse("Invalid request.");
        return ResponseEntity.status(HttpStatus.BAD_REQUEST).body(message);
    }
}
