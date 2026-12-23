# T3 Code Runtime Notes

- Internal delegation inherits caller permission ceiling and never escalates.
- Uses `server_verified` distribution attachment verifying local worker-visible target readability (`SERVER_VISIBILITY_UNPROVEN` on failure).
