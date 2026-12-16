"""Local UK stand-in vehicle provider (planes, buses, trains).

Generates deterministic, smoothly moving UK stand-in vehicles so the map,
mode controls, unified search, and detail cards can be shaped before any
external transport API is chosen.

Honesty rule (project rule): stand-in data is never presented as live, and never
names an external transport provider that was not actually called.
"""

from __future__ import annotations

import math
import time
from datetime import datetime, timezone
from typing import Any

from .base import VehicleProvider, in_bbox

STANDIN_SOURCE = "Stand-in data (local — no live feed connected)"

# Multi-point corridors across the UK so planes, buses, and trains move smoothly
# and predictably along realistic paths when polled.
_DEMO_FLEET: list[dict[str, Any]] = [
    # ------------------------------------------------------------------ PLANES
    {
        "id": "plane-baw1442",
        "type": "plane",
        "label": "BAW1442",
        "title": "BAW1442",
        "subtitle": "LHR → EDI",
        "speed": 438,
        "speedUnit": "kt",
        "cycleSec": 1800,
        "phase": 0.12,
        "waypoints": [(51.4700, -0.4543), (52.9500, -1.5500), (54.7800, -2.5500), (55.9500, -3.3725)],
        "fields": {
            "callsign": "BAW1442",
            "registration": "G-EUUU",
            "hex": "4009c8",
            "aircraftType": "Airbus A320",
            "route": "London Heathrow (LHR) → Edinburgh (EDI)",
            "altitudeFt": 36000,
            "groundSpeedKt": 438,
            "verticalRateFpm": 0,
            "squawk": "4211",
        },
    },
    {
        "id": "plane-ezy804",
        "type": "plane",
        "label": "EZY804",
        "title": "EZY804",
        "subtitle": "LGW → GLA",
        "speed": 412,
        "speedUnit": "kt",
        "cycleSec": 2000,
        "phase": 0.44,
        "waypoints": [(51.1537, -0.1821), (52.6800, -1.9800), (54.4500, -3.2000), (55.8719, -4.4331)],
        "fields": {
            "callsign": "EZY804",
            "registration": "G-UZHA",
            "hex": "407574",
            "aircraftType": "Airbus A320neo",
            "route": "London Gatwick (LGW) → Glasgow (GLA)",
            "altitudeFt": 34000,
            "groundSpeedKt": 412,
            "verticalRateFpm": -320,
            "squawk": "5124",
        },
    },
    {
        "id": "plane-log512",
        "type": "plane",
        "label": "LOG512",
        "title": "LOG512",
        "subtitle": "ABZ → BRS",
        "speed": 345,
        "speedUnit": "kt",
        "cycleSec": 2200,
        "phase": 0.30,
        "waypoints": [(57.2019, -2.1978), (55.4000, -2.7500), (53.4500, -2.7000), (51.3827, -2.7191)],
        "fields": {
            "callsign": "LOG512",
            "registration": "G-SAJO",
            "hex": "406e22",
            "aircraftType": "Embraer ERJ-145",
            "route": "Aberdeen (ABZ) → Bristol (BRS)",
            "altitudeFt": 29000,
            "groundSpeedKt": 345,
            "verticalRateFpm": 0,
            "squawk": "3410",
        },
    },
    {
        "id": "plane-vir45",
        "type": "plane",
        "label": "VIR45",
        "title": "VIR45",
        "subtitle": "LHR → JFK",
        "speed": 476,
        "speedUnit": "kt",
        "cycleSec": 1900,
        "phase": 0.25,
        "waypoints": [(51.4700, -0.4543), (51.8500, -2.3500), (52.1800, -4.5000), (52.5000, -6.4000)],
        "fields": {
            "callsign": "VIR45",
            "registration": "G-VLUX",
            "hex": "407780",
            "aircraftType": "Airbus A350-1000",
            "route": "London Heathrow (LHR) → New York (JFK)",
            "altitudeFt": 38000,
            "groundSpeedKt": 476,
            "verticalRateFpm": 640,
            "squawk": "7612",
        },
    },
    {
        "id": "plane-exS207",
        "type": "plane",
        "label": "EXS207",
        "title": "EXS207",
        "subtitle": "LBA → FAO",
        "speed": 424,
        "speedUnit": "kt",
        "cycleSec": 1750,
        "phase": 0.62,
        "waypoints": [(53.8659, -1.6606), (52.4000, -1.7500), (50.8500, -1.8500), (49.7000, -2.1000)],
        "fields": {
            "callsign": "EXS207",
            "registration": "G-JZBL",
            "hex": "40717a",
            "aircraftType": "Boeing 737-800",
            "route": "Leeds Bradford (LBA) → Faro (FAO)",
            "altitudeFt": 35000,
            "groundSpeedKt": 424,
            "verticalRateFpm": 0,
            "squawk": "2245",
        },
    },
    {
        "id": "plane-ryr661",
        "type": "plane",
        "label": "RYR661",
        "title": "RYR661",
        "subtitle": "MAN → BFS",
        "speed": 368,
        "speedUnit": "kt",
        "cycleSec": 1400,
        "phase": 0.50,
        "waypoints": [(53.3537, -2.2750), (53.9500, -3.7500), (54.4500, -5.2000), (54.6575, -6.2158)],
        "fields": {
            "callsign": "RYR661",
            "registration": "EI-EKR",
            "hex": "4ca811",
            "aircraftType": "Boeing 737-800",
            "route": "Manchester (MAN) → Belfast Int'l (BFS)",
            "altitudeFt": 24000,
            "groundSpeedKt": 368,
            "verticalRateFpm": -800,
            "squawk": "6301",
        },
    },
    {
        "id": "plane-ezy219",
        "type": "plane",
        "label": "EZY219",
        "title": "EZY219",
        "subtitle": "BHX → BFS",
        "speed": 379,
        "speedUnit": "kt",
        "cycleSec": 1550,
        "phase": 0.18,
        "waypoints": [(52.4539, -1.7480), (53.3000, -3.3500), (54.1000, -4.9500), (54.6575, -6.2158)],
        "fields": {
            "callsign": "EZY219",
            "registration": "G-EZOA",
            "hex": "406d95",
            "aircraftType": "Airbus A320",
            "route": "Birmingham (BHX) → Belfast Int'l (BFS)",
            "altitudeFt": 28000,
            "groundSpeedKt": 379,
            "verticalRateFpm": 450,
            "squawk": "4432",
        },
    },
    {
        "id": "plane-baw1326",
        "type": "plane",
        "label": "BAW1326",
        "title": "BAW1326",
        "subtitle": "LHR → NCL",
        "speed": 405,
        "speedUnit": "kt",
        "cycleSec": 1650,
        "phase": 0.72,
        "waypoints": [(51.4700, -0.4543), (52.9500, -0.8500), (54.1500, -1.3000), (55.0375, -1.6917)],
        "fields": {
            "callsign": "BAW1326",
            "registration": "G-TTNB",
            "hex": "4075b2",
            "aircraftType": "Airbus A320neo",
            "route": "London Heathrow (LHR) → Newcastle (NCL)",
            "altitudeFt": 31000,
            "groundSpeedKt": 405,
            "verticalRateFpm": -500,
            "squawk": "5207",
        },
    },
    {
        "id": "plane-klm1065",
        "type": "plane",
        "label": "KLM1065",
        "title": "KLM1065",
        "subtitle": "AMS → CWL",
        "speed": 392,
        "speedUnit": "kt",
        "cycleSec": 1700,
        "phase": 0.35,
        "waypoints": [(52.1000, 1.5000), (51.8000, -0.3000), (51.5500, -2.0500), (51.3967, -3.3433)],
        "fields": {
            "callsign": "KLM1065",
            "registration": "PH-EXV",
            "hex": "4857c1",
            "aircraftType": "Embraer E190",
            "route": "Amsterdam (AMS) → Cardiff (CWL)",
            "altitudeFt": 26000,
            "groundSpeedKt": 392,
            "verticalRateFpm": -700,
            "squawk": "7314",
        },
    },
    {
        "id": "plane-ezy6012",
        "type": "plane",
        "label": "EZY6012",
        "title": "EZY6012",
        "subtitle": "STN → EDI",
        "speed": 418,
        "speedUnit": "kt",
        "cycleSec": 1850,
        "phase": 0.82,
        "waypoints": [(51.8850, 0.2350), (53.2500, -0.9000), (54.7000, -2.1000), (55.9500, -3.3725)],
        "fields": {
            "callsign": "EZY6012",
            "registration": "G-EZTY",
            "hex": "40622d",
            "aircraftType": "Airbus A320",
            "route": "London Stansted (STN) → Edinburgh (EDI)",
            "altitudeFt": 33000,
            "groundSpeedKt": 418,
            "verticalRateFpm": 0,
            "squawk": "1420",
        },
    },

    # ------------------------------------------------------------------- BUSES
    {
        "id": "bus-lon-38",
        "type": "bus",
        "label": "38",
        "title": "Bus 38 → Victoria",
        "subtitle": "London · Arriva London",
        "speed": 14,
        "speedUnit": "mph",
        "cycleSec": 640,
        "phase": 0.22,
        "waypoints": [(51.5512, -0.0564), (51.5319, -0.1058), (51.5152, -0.1304), (51.4965, -0.1447)],
        "fields": {
            "route": "38",
            "destination": "Victoria Station",
            "operator": "Arriva London",
            "status": "On time",
            "delayMinutes": 0,
            "nextStop": "Piccadilly Circus (Stop E)",
            "vehicleRef": "LTZ 1428",
            "speedMph": 14,
        },
    },
    {
        "id": "bus-lon-73",
        "type": "bus",
        "label": "73",
        "title": "Bus 73 → Oxford Circus",
        "subtitle": "London · Arriva London",
        "speed": 12,
        "speedUnit": "mph",
        "cycleSec": 580,
        "phase": 0.65,
        "waypoints": [(51.5646, -0.0748), (51.5390, -0.1025), (51.5290, -0.1255), (51.5154, -0.1419)],
        "fields": {
            "route": "73",
            "destination": "Oxford Circus",
            "operator": "Arriva London",
            "status": "3 min late",
            "delayMinutes": 3,
            "nextStop": "Euston Square (Stop P)",
            "vehicleRef": "LTZ 1192",
            "speedMph": 12,
        },
    },
    {
        "id": "bus-lon-15",
        "type": "bus",
        "label": "15",
        "title": "Bus 15 → Trafalgar Square",
        "subtitle": "London · Blue Triangle",
        "speed": 11,
        "speedUnit": "mph",
        "cycleSec": 520,
        "phase": 0.40,
        "waypoints": [(51.5112, -0.0119), (51.5118, -0.0750), (51.5136, -0.0984), (51.5080, -0.1281)],
        "fields": {
            "route": "15",
            "destination": "Trafalgar Square",
            "operator": "Blue Triangle",
            "status": "On time",
            "delayMinutes": 0,
            "nextStop": "St Paul's Cathedral (Stop SK)",
            "vehicleRef": "LTZ 1604",
            "speedMph": 11,
        },
    },
    {
        "id": "bus-man-192",
        "type": "bus",
        "label": "192",
        "title": "Bus 192 → Hazel Grove",
        "subtitle": "Manchester · Bee Network",
        "speed": 18,
        "speedUnit": "mph",
        "cycleSec": 720,
        "phase": 0.15,
        "waypoints": [(53.4808, -2.2374), (53.4420, -2.1890), (53.4106, -2.1575), (53.3765, -2.1210)],
        "fields": {
            "route": "192",
            "destination": "Hazel Grove Park & Ride",
            "operator": "Stagecoach Manchester (Bee Network)",
            "status": "2 min late",
            "delayMinutes": 2,
            "nextStop": "Levenshulme Library",
            "vehicleRef": "SM-10842",
            "speedMph": 18,
        },
    },
    {
        "id": "bus-man-43",
        "type": "bus",
        "label": "43",
        "title": "Bus 43 → Manchester Airport",
        "subtitle": "Manchester · Bee Network",
        "speed": 21,
        "speedUnit": "mph",
        "cycleSec": 760,
        "phase": 0.58,
        "waypoints": [(53.4808, -2.2374), (53.4525, -2.2238), (53.4125, -2.2301), (53.3651, -2.2728)],
        "fields": {
            "route": "43",
            "destination": "Manchester Airport",
            "operator": "Stagecoach Manchester (Bee Network)",
            "status": "On time",
            "delayMinutes": 0,
            "nextStop": "Withington Library",
            "vehicleRef": "SM-11205",
            "speedMph": 21,
        },
    },
    {
        "id": "bus-bhm-50",
        "type": "bus",
        "label": "50",
        "title": "Bus 50 → Druids Heath",
        "subtitle": "Birmingham · National Express WM",
        "speed": 16,
        "speedUnit": "mph",
        "cycleSec": 660,
        "phase": 0.31,
        "waypoints": [(52.4796, -1.8940), (52.4565, -1.8842), (52.4332, -1.8935), (52.4041, -1.8860)],
        "fields": {
            "route": "50",
            "destination": "Druids Heath",
            "operator": "National Express West Midlands",
            "status": "On time",
            "delayMinutes": 0,
            "nextStop": "Moseley Village",
            "vehicleRef": "NX-6841",
            "speedMph": 16,
        },
    },
    {
        "id": "bus-bhm-x1",
        "type": "bus",
        "label": "X1",
        "title": "Bus X1 → Coventry",
        "subtitle": "Birmingham · National Express WM",
        "speed": 29,
        "speedUnit": "mph",
        "cycleSec": 840,
        "phase": 0.74,
        "waypoints": [(52.4796, -1.8940), (52.4539, -1.7480), (52.4290, -1.6220), (52.4068, -1.5197)],
        "fields": {
            "route": "X1",
            "destination": "Coventry Pool Meadow",
            "operator": "National Express West Midlands",
            "status": "4 min late",
            "delayMinutes": 4,
            "nextStop": "Birmingham International",
            "vehicleRef": "NX-6912",
            "speedMph": 29,
        },
    },
    {
        "id": "bus-brs-75",
        "type": "bus",
        "label": "75",
        "title": "Bus 75 → Cribbs Causeway",
        "subtitle": "Bristol · First West of England",
        "speed": 15,
        "speedUnit": "mph",
        "cycleSec": 700,
        "phase": 0.45,
        "waypoints": [(51.4250, -2.6050), (51.4545, -2.5879), (51.4822, -2.5890), (51.5256, -2.5964)],
        "fields": {
            "route": "75",
            "destination": "Cribbs Causeway",
            "operator": "First West of England",
            "status": "1 min late",
            "delayMinutes": 1,
            "nextStop": "The Centre (C7)",
            "vehicleRef": "FWE-33941",
            "speedMph": 15,
        },
    },
    {
        "id": "bus-lds-36",
        "type": "bus",
        "label": "36",
        "title": "Bus 36 → Harrogate & Ripon",
        "subtitle": "Leeds · Transdev Harrogate",
        "speed": 26,
        "speedUnit": "mph",
        "cycleSec": 900,
        "phase": 0.28,
        "waypoints": [(53.7965, -1.5356), (53.8540, -1.5380), (53.9921, -1.5418), (54.1356, -1.5236)],
        "fields": {
            "route": "36",
            "destination": "Ripon Bus Station",
            "operator": "The Harrogate Bus Company",
            "status": "On time",
            "delayMinutes": 0,
            "nextStop": "Harewood Village",
            "vehicleRef": "THB-3624",
            "speedMph": 26,
        },
    },
    {
        "id": "bus-edi-26",
        "type": "bus",
        "label": "26",
        "title": "Bus 26 → Seton Sands",
        "subtitle": "Edinburgh · Lothian Buses",
        "speed": 17,
        "speedUnit": "mph",
        "cycleSec": 680,
        "phase": 0.52,
        "waypoints": [(55.9410, -3.2850), (55.9520, -3.1965), (55.9525, -3.1120), (55.9688, -2.9310)],
        "fields": {
            "route": "26",
            "destination": "Seton Sands",
            "operator": "Lothian Buses",
            "status": "On time",
            "delayMinutes": 0,
            "nextStop": "Princes Street (Stop PT)",
            "vehicleRef": "LB-582",
            "speedMph": 17,
        },
    },
    {
        "id": "bus-ncl-q3",
        "type": "bus",
        "label": "Q3",
        "title": "Bus Q3 → Great Park",
        "subtitle": "Newcastle · Go North East",
        "speed": 16,
        "speedUnit": "mph",
        "cycleSec": 620,
        "phase": 0.19,
        "waypoints": [(54.9620, -1.5640), (54.9708, -1.6132), (55.0040, -1.6195), (55.0355, -1.6350)],
        "fields": {
            "route": "Q3",
            "destination": "Newcastle Great Park",
            "operator": "Go North East",
            "status": "On time",
            "delayMinutes": 0,
            "nextStop": "Haymarket Bus Station",
            "vehicleRef": "GNE-5441",
            "speedMph": 16,
        },
    },
    {
        "id": "bus-cwl-17",
        "type": "bus",
        "label": "17",
        "title": "Bus 17 → Ely",
        "subtitle": "Cardiff · Cardiff Bus",
        "speed": 14,
        "speedUnit": "mph",
        "cycleSec": 560,
        "phase": 0.77,
        "waypoints": [(51.4775, -3.1790), (51.4810, -3.2040), (51.4785, -3.2350), (51.4720, -3.2550)],
        "fields": {
            "route": "17",
            "destination": "Ely Grand Avenue",
            "operator": "Cardiff Bus",
            "status": "2 min late",
            "delayMinutes": 2,
            "nextStop": "Canton Chapter Arts",
            "vehicleRef": "CB-267",
            "speedMph": 14,
        },
    },

    # ------------------------------------------------------------------ TRAINS
    {
        "id": "train-1a23",
        "type": "train",
        "label": "1A23",
        "title": "1A23 · London Euston → Manchester Piccadilly",
        "subtitle": "Avanti West Coast",
        "speed": 118,
        "speedUnit": "mph",
        "cycleSec": 1500,
        "phase": 0.34,
        "positionType": "estimate",
        "waypoints": [(51.5282, -0.1337), (52.0344, -0.7740), (52.3712, -1.2512), (53.0890, -2.4330), (53.4774, -2.2309)],
        "fields": {
            "headcode": "1A23",
            "origin": "London Euston",
            "destination": "Manchester Piccadilly",
            "operator": "Avanti West Coast",
            "status": "On time",
            "delayMinutes": 0,
            "platform": "6",
            "lastTimingPoint": "Rugby (passed 2 min ago)",
            "nextTimingPoint": "Stoke-on-Trent",
            "speedMph": 118,
        },
    },
    {
        "id": "train-1s14",
        "type": "train",
        "label": "1S14",
        "title": "1S14 · London King's Cross → Edinburgh",
        "subtitle": "LNER",
        "speed": 122,
        "speedUnit": "mph",
        "cycleSec": 1850,
        "phase": 0.48,
        "positionType": "estimate",
        "waypoints": [(51.5308, -0.1238), (52.5744, -0.2500), (53.9583, -1.0932), (54.9685, -1.6170), (55.9520, -3.1890)],
        "fields": {
            "headcode": "1S14",
            "origin": "London King's Cross",
            "destination": "Edinburgh Waverley",
            "operator": "LNER",
            "status": "4 min late",
            "delayMinutes": 4,
            "platform": "3",
            "lastTimingPoint": "York (passed 5 min ago)",
            "nextTimingPoint": "Darlington",
            "speedMph": 122,
        },
    },
    {
        "id": "train-1c16",
        "type": "train",
        "label": "1C16",
        "title": "1C16 · London Paddington → Bristol Temple Meads",
        "subtitle": "Great Western Railway",
        "speed": 112,
        "speedUnit": "mph",
        "cycleSec": 1350,
        "phase": 0.25,
        "positionType": "timing_point",
        "waypoints": [(51.5154, -0.1755), (51.4590, -0.9718), (51.5655, -1.7856), (51.3778, -2.3568), (51.4490, -2.5811)],
        "fields": {
            "headcode": "1C16",
            "origin": "London Paddington",
            "destination": "Bristol Temple Meads",
            "operator": "Great Western Railway",
            "status": "On time",
            "delayMinutes": 0,
            "platform": "9",
            "lastTimingPoint": "Swindon (reported 1 min ago)",
            "nextTimingPoint": "Chippenham",
            "speedMph": 112,
        },
    },
    {
        "id": "train-1v54",
        "type": "train",
        "label": "1V54",
        "title": "1V54 · Newcastle → Bristol Temple Meads",
        "subtitle": "CrossCountry",
        "speed": 98,
        "speedUnit": "mph",
        "cycleSec": 1900,
        "phase": 0.61,
        "positionType": "estimate",
        "waypoints": [(54.9685, -1.6170), (53.7949, -1.5476), (53.3782, -1.4622), (52.4778, -1.8989), (51.4490, -2.5811)],
        "fields": {
            "headcode": "1V54",
            "origin": "Newcastle",
            "destination": "Bristol Temple Meads",
            "operator": "CrossCountry",
            "status": "7 min late",
            "delayMinutes": 7,
            "platform": "8B",
            "lastTimingPoint": "Birmingham New Street",
            "nextTimingPoint": "Cheltenham Spa",
            "speedMph": 98,
        },
    },
    {
        "id": "train-1r42",
        "type": "train",
        "label": "1R42",
        "title": "1R42 · Edinburgh → Glasgow Queen Street",
        "subtitle": "ScotRail",
        "speed": 84,
        "speedUnit": "mph",
        "cycleSec": 980,
        "phase": 0.40,
        "positionType": "timing_point",
        "waypoints": [(55.9520, -3.1890), (55.9460, -3.2180), (55.9860, -3.7910), (55.8622, -4.2512)],
        "fields": {
            "headcode": "1R42",
            "origin": "Edinburgh Waverley",
            "destination": "Glasgow Queen Street",
            "operator": "ScotRail",
            "status": "On time",
            "delayMinutes": 0,
            "platform": "2",
            "lastTimingPoint": "Falkirk High",
            "nextTimingPoint": "Croy",
            "speedMph": 84,
        },
    },
    {
        "id": "train-1e31",
        "type": "train",
        "label": "1E31",
        "title": "1E31 · Manchester Victoria → Leeds",
        "subtitle": "TransPennine Express",
        "speed": 72,
        "speedUnit": "mph",
        "cycleSec": 920,
        "phase": 0.17,
        "positionType": "estimate",
        "waypoints": [(53.4875, -2.2422), (53.6485, -1.7845), (53.6920, -1.6270), (53.7949, -1.5476)],
        "fields": {
            "headcode": "1E31",
            "origin": "Manchester Victoria",
            "destination": "Leeds",
            "operator": "TransPennine Express",
            "status": "2 min late",
            "delayMinutes": 2,
            "platform": "11",
            "lastTimingPoint": "Huddersfield",
            "nextTimingPoint": "Dewsbury",
            "speedMph": 72,
        },
    },
    {
        "id": "train-1b28",
        "type": "train",
        "label": "1B28",
        "title": "1B28 · Cardiff Central → London Paddington",
        "subtitle": "Great Western Railway",
        "speed": 106,
        "speedUnit": "mph",
        "cycleSec": 1450,
        "phase": 0.10,
        "positionType": "timing_point",
        "waypoints": [(51.4759, -3.1782), (51.5889, -2.9990), (51.5140, -2.5420), (51.5655, -1.7856), (51.5154, -0.1755)],
        "fields": {
            "headcode": "1B28",
            "origin": "Cardiff Central",
            "destination": "London Paddington",
            "operator": "Great Western Railway",
            "status": "On time",
            "delayMinutes": 0,
            "platform": "1",
            "lastTimingPoint": "Newport (South Wales)",
            "nextTimingPoint": "Bristol Parkway",
            "speedMph": 106,
        },
    },
    {
        "id": "train-9t34",
        "type": "train",
        "label": "9T34",
        "title": "9T34 · Brighton → Bedford",
        "subtitle": "Thameslink",
        "speed": 78,
        "speedUnit": "mph",
        "cycleSec": 1300,
        "phase": 0.54,
        "positionType": "estimate",
        "waypoints": [(50.8289, -0.1411), (51.1566, -0.1610), (51.5050, -0.0860), (51.5308, -0.1260), (52.1364, -0.4796)],
        "fields": {
            "headcode": "9T34",
            "origin": "Brighton",
            "destination": "Bedford",
            "operator": "Thameslink",
            "status": "On time",
            "delayMinutes": 0,
            "platform": "4",
            "lastTimingPoint": "London Bridge",
            "nextTimingPoint": "Farringdon",
            "speedMph": 78,
        },
    },
    {
        "id": "train-1w18",
        "type": "train",
        "label": "1W18",
        "title": "1W18 · London Waterloo → Southampton Central",
        "subtitle": "South Western Railway",
        "speed": 88,
        "speedUnit": "mph",
        "cycleSec": 1150,
        "phase": 0.70,
        "positionType": "timing_point",
        "waypoints": [(51.5031, -0.1132), (51.3189, -0.5568), (51.2683, -1.0870), (51.0674, -1.3198), (50.9078, -1.4136)],
        "fields": {
            "headcode": "1W18",
            "origin": "London Waterloo",
            "destination": "Southampton Central",
            "operator": "South Western Railway",
            "status": "1 min late",
            "delayMinutes": 1,
            "platform": "2",
            "lastTimingPoint": "Winchester",
            "nextTimingPoint": "Southampton Airport Parkway",
            "speedMph": 88,
        },
    },
    {
        "id": "train-1m11",
        "type": "train",
        "label": "1M11",
        "title": "1M11 · Glasgow Central → London Euston",
        "subtitle": "Avanti West Coast",
        "speed": 120,
        "speedUnit": "mph",
        "cycleSec": 2100,
        "phase": 0.28,
        "positionType": "estimate",
        "waypoints": [(55.8591, -4.2581), (54.8909, -2.9336), (53.7556, -2.7072), (53.0890, -2.4330), (51.5282, -0.1337)],
        "fields": {
            "headcode": "1M11",
            "origin": "Glasgow Central",
            "destination": "London Euston",
            "operator": "Avanti West Coast",
            "status": "On time",
            "delayMinutes": 0,
            "platform": "4",
            "lastTimingPoint": "Carlisle (passed 6 min ago)",
            "nextTimingPoint": "Oxenholme Lake District",
            "speedMph": 120,
        },
    },
]


def _bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Initial compass bearing in degrees [0, 360) from point 1 to point 2."""
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dlon = math.radians(lon2 - lon1)
    y = math.sin(dlon) * math.cos(phi2)
    x = math.cos(phi1) * math.sin(phi2) - math.sin(phi1) * math.cos(phi2) * math.cos(dlon)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def _interpolate_route(
    waypoints: list[tuple[float, float]],
    progress: float,
) -> tuple[float, float, float]:
    """Ping-pong smoothly along waypoints and return (lat, lon, heading_deg)."""
    cycle = progress % 2.0
    if cycle <= 1.0:
        pts = waypoints
        t = cycle
    else:
        pts = list(reversed(waypoints))
        t = cycle - 1.0

    seg_lengths: list[float] = []
    total = 0.0
    for i in range(len(pts) - 1):
        dlat = pts[i + 1][0] - pts[i][0]
        dlon = (pts[i + 1][1] - pts[i][1]) * math.cos(math.radians((pts[i][0] + pts[i + 1][0]) * 0.5))
        length = math.hypot(dlat, dlon)
        seg_lengths.append(length)
        total += length

    if total <= 0.0:
        return (pts[0][0], pts[0][1], 0.0)

    target = t * total
    acc = 0.0
    for i, seg_len in enumerate(seg_lengths):
        if acc + seg_len >= target or i == len(seg_lengths) - 1:
            frac = (target - acc) / seg_len if seg_len > 0 else 0.0
            frac = max(0.0, min(1.0, frac))
            lat = pts[i][0] + (pts[i + 1][0] - pts[i][0]) * frac
            lon = pts[i][1] + (pts[i + 1][1] - pts[i][1]) * frac
            heading = _bearing_deg(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1])
            return (round(lat, 5), round(lon, 5), round(heading, 1))
        acc += seg_len

    return (pts[-1][0], pts[-1][1], 0.0)


def _position_note(vtype: str, pos_type: str) -> str:
    if vtype == "train":
        if pos_type == "timing_point":
            return "Stand-in timing-point report — not live, not GPS"
        return "Stand-in estimated position — not live, not GPS"
    if vtype == "plane":
        return "Stand-in tracker position — not live"
    return "Stand-in bus position — not live"


class DemoProvider(VehicleProvider):
    """Deterministic UK stand-in vehicle generator for layout shaping."""

    name = STANDIN_SOURCE
    live = False
    is_stand_in = True

    def fetch_vehicles(
        self,
        modes: list[str],
        bbox: tuple[float, float, float, float] | None = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        ts = time.time() if now is None else float(now)
        iso = datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        mode_set = set(modes)

        sources = {
            m: {
                "name": self.name,
                "live": False,
                "standIn": True,
            }
            for m in modes
        }

        vehicles: list[dict[str, Any]] = []
        for entry in _DEMO_FLEET:
            vtype = entry["type"]
            if vtype not in mode_set:
                continue
            progress = (ts / entry["cycleSec"]) + entry["phase"]
            lat, lon, heading = _interpolate_route(entry["waypoints"], progress)
            if not in_bbox(lat, lon, bbox):
                continue

            pos_type = entry.get("positionType", "standin")
            fields = dict(entry["fields"])
            fields["headingDeg"] = heading

            vehicles.append(
                {
                    "id": entry["id"],
                    "type": vtype,
                    "label": entry["label"],
                    "title": entry["title"],
                    "subtitle": entry["subtitle"],
                    "lat": lat,
                    "lon": lon,
                    "heading": heading,
                    "speed": entry["speed"],
                    "speedUnit": entry["speedUnit"],
                    "positionType": pos_type,
                    "positionNote": _position_note(vtype, pos_type),
                    "isStandIn": True,
                    "source": self.name,
                    "updatedAt": iso,
                    "fields": fields,
                }
            )

        return {
            "fetchedAt": iso,
            "sources": sources,
            "vehicles": vehicles,
        }
