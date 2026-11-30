# Seclusa Transport

A live map of UK planes, buses, and trains for your phone or computer.

- Search from a built-in list of UK towns, stations, and airports, then switch Planes, Buses, or Trains on when you want to see them.
- Made for friends and family: the web version asks for a shared passphrase before anything loads.
- Never asks for your GPS location, with no accounts and no adverts.
- Train positions are estimates, not live GPS — always check station boards before travelling, and never use this app for navigation.
- Open: https://ambr3.github.io/transport/

## Licence

GPL-3.0. See [LICENSE.txt](LICENSE.txt).

Live map and transport data come from external open services under their own licences:

- **Maps:** © OpenStreetMap contributors ([openstreetmap.org/copyright](https://www.openstreetmap.org/copyright)), Open Database Licence 1.0.
- **Planes:** adsb.lol contributors, Open Database Licence 1.0 (not for navigation).
- **Buses:** bustimes.org / UK Department for Transport Bus Open Data Service, Open Government Licence v3.0.
- **Trains:** railinfo.uk, powered by National Rail Enquiries (Rail Delivery Group), Open Government Licence v3.0.

## Disclaimer

These projects are built by a hobbyist with AI coding tools, mainly Cursor. I review the code as well as I can, but I'm not a professional software developer, and the code has not been independently security audited.

The phone site is a static page. Planes and trains on the phone go through a small Cloudflare helper. Buses on the phone come straight from bustimes.org. On a computer, a local helper on this machine does the feeds instead. Even so, use them at your own risk. I'd avoid relying on them for anything that handles sensitive data or needs strong security.

The code is open source, so anyone is welcome to read, improve, or fix it. If you spot a security issue or a bug, please open an issue or a pull request.
