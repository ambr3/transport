# Seclusa Transport

A map of planes (worldwide), UK buses and trains, plus paths, cycle routes, and places from OpenStreetMap.

https://ambr3.github.io/transport/

Map-only works with every layer off — type a town name to move the map. Turn a button on only when you want that thing. The app does not use where you are standing. It asks you first before it looks up a named station or bus stop.

## Friends and family for now

Right now this app is for friends and family. That is why there is a shared password on the page. It is not a private account of your own — just a lock so the live map is not open to everyone yet.

If you are really interested, [contact me](https://ambr3.github.io/site/) for the password.

## Privacy

Live planes, buses, trains, paths, and places are looked up only after you turn that button on. Lookup place sends the typed town name (not GPS). The map pictures themselves load once the page is open (and, on the public site, once the shared password is accepted).

No account. No adverts. No tracking.

The map and the live dots come from other free websites. When a button is on, that website can see that your phone asked, and sometimes which area, station, or stop you asked about.

## Where it comes from

- **Map, paths, places, and town search** — OpenStreetMap (tiles, Overpass, Nominatim / Photon). They can see which part of the map you are looking at, or the typed place name for Lookup place — not GPS.
- **Planes** — adsb.lol. Up to 250 nautical miles around the map centre, anywhere the feeders cover. Not for flying.
- **Buses and bus stops** — bustimes.org, using UK government bus data, through the app helper. The helper asks for the area on the map, and the stop if you ask for times. UK only.
- **Trains and station boards** — railinfo.uk, from Network Rail and National Rail. The dots are guesses, not exact spots. A station board tells them which station you chose. Check the real board. UK only.
- **Paths and cycle routes** — OpenStreetMap footpaths, bridleways, cycleways, and signed networks for the area on screen.
- **Places** — OpenStreetMap restaurants, cafes, pubs, museums, parks, and similar named spots for the area on screen. Opt-in. Tags can be wrong — not a guidebook.

## Credits, in the words they ask for

**OpenStreetMap** (map pictures, paths, places, and town search). Their [attribution guidelines](https://osmfoundation.org/wiki/Licence/Attribution_Guidelines) and [tile policy](https://operations.osmfoundation.org/policies/tiles/) ask for this, with a link to the licence page:

© OpenStreetMap contributors  
https://www.openstreetmap.org/copyright

**adsb.lol** (planes). Their API page says the data is under the Open Database Licence 1.0. They do not give a different sentence. That licence asks for a notice that the data came from them and is under that licence:

Aircraft positions were obtained from adsb.lol and are available under the Open Database Licence: https://opendatacommons.org/licenses/odbl/1-0/

**UK public bus data.** The [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/) asks for this line when the publisher does not give another one:

Contains public sector information licensed under the Open Government Licence v3.0.

The [bus open data rules](https://www.legislation.gov.uk/uksi/2020/749/regulation/16/made) also ask for these words in the app:

The information has been taken from the bus open data digital service internet site.  
While the Secretary of State strives to preserve the integrity and quality of information on the bus open data digital service internet site, the Secretary of State cannot warrant the accuracy or quality of the information on the site.  
This app does not have the endorsement, affiliation, support or approval of the Secretary of State.

bustimes.org does not ask for its own credit line. On its [data page](https://bustimes.org/data) it passes on this Greater Manchester line, so it is included here:

Contains Transport for Greater Manchester data. Contains OS data © Crown copyright and database right 2025. © OpenStreetMap contributors

**National Rail Enquiries** (trains and station boards, via railinfo.uk). Their developer guidelines, section 4, ask for a link to National Rail and these words. On a mixed map this page is the attribution page. On a station board the same words are shown next to the times:

Powered by National Rail Enquiries  
https://www.nationalrail.co.uk/

Network Rail’s feeds use the Open Government Licence line above. They also say this app must not be called official, and must not use their logo.

## Please remember

Do not use this app to find your way. It is not an official service. The information can be wrong or late. Check the real screen and the real signs.

## Disclaimer

This project was built by a hobbyist using AI coding tools, mainly Cursor. I review the code as carefully as I can, but I'm not a professional software developer.

The public site uses a small Cloudflare helper for the shared password and the live feeds. A local copy can use the Python helper on this computer instead. Use it at your own risk. Avoid relying on it for anything that handles sensitive data or needs strong security.

The code is open source, so anyone is welcome to read, improve, or fix it. If you spot a security issue or a bug, please open an issue or a pull request.

## Licence

GPL-3.0. See [LICENSE.txt](LICENSE.txt).
