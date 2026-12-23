# Super Engineering (SE) Role Configuration

- **Resolution precedence**: `--roles <path>` > `<project>/.renacimiento/roles.se.json` > `~/.config/renacimiento/roles.se.json` (`allowUserDefaultRoles: true`).
- **Option encoding**: Maps typed `options.effort` to SE `--reasoning` values advertised by the selected provider.
- **Trust ceiling**: Project configs cannot override host trust or bypass flags.
