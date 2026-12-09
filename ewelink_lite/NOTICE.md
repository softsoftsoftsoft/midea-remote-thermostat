# Third-party notice: `ewelink_lite/`

`ewelink_lite/base.py` and `ewelink_lite/cloud.py` are derived from
[AlexxIT/SonoffLAN](https://github.com/AlexxIT/SonoffLAN), specifically
`custom_components/sonoff/core/ewelink/`.

SonoffLAN is distributed under the MIT License:

```
MIT License

Copyright (c) 2021 AlexxIT
```

They are vendored here for one reason only: this project needs to read a
temperature value from the eWeLink cloud and does not want to pull in a whole
Home Assistant integration. No Home Assistant code paths are used; only
`XRegistryCloud.login()` / `get_homes()` / `get_devices()` are called.

If you prefer not to vendor it, `pip install` a maintained eWeLink client and
change the import in `climate_daemon.py` (`from ewelink_lite.cloud import
XRegistryCloud`).

The rest of this repository is MIT-licensed; see `LICENSE`.
