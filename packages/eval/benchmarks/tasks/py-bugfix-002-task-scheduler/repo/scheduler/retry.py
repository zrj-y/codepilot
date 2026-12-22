def can_retry(failed_attempt: int, max_retries: int) -> bool:
    return failed_attempt < max_retries


def next_retry_delay_ms(failed_attempt: int, base_delay_ms: int, max_delay_ms: int) -> int:
    return base_delay_ms * failed_attempt
