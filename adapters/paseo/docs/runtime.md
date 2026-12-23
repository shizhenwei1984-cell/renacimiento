# Paseo Runtime Notes

- Uses `server_verified` distribution attachment to confirm local worker-visible readability before writing `<dataRoot>/registrations/paseo.json`.
- Unproven required visibility fails closed with `SERVER_VISIBILITY_UNPROVEN` (exit 3).
