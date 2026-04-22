"""
Seed ~10 sample venues around Limerick, Ireland, for local development.

Usage (from project root or backend/):
  python seed_venues.py              # upsert the seed venues
  python seed_venues.py --randomize  # also randomise occupancy / status
  python seed_venues.py --clean      # remove every doc tagged by this seeder

All seeded documents are tagged with:
    seed_tag: "dev-seed-limerick"
so --clean can find and remove them without touching real data.

Seeded venues are created unowned (owner_uid = None) so a business
account can exercise the Phase 4 "Claim this venue" flow on them.
"""

from __future__ import annotations

import argparse
import os
import random
import re
import sys
from typing import List

import firebase_admin
from firebase_admin import credentials, firestore

SERVICE_ACCOUNT = os.getenv("GOOGLE_APPLICATION_CREDENTIALS", "serviceAccountKey.json")
SEED_TAG = "dev-seed-limerick"

# Curated list of real Limerick pubs, bars, cafes and restaurants. The
# app is built around hospitality venues, so we seed only those (no
# museums / libraries / stadiums).
VENUES: List[dict] = [
    # ----- Pubs / Bars -----
    {
        "name": "The Locke Bar",
        "type": "Pub",
        "capacity": 180,
        "address": "3 George's Quay, Limerick",
        "location": {"lat": 52.6651, "lng": -8.6245},
    },
    {
        "name": "Dolan's",
        "type": "Pub",
        "capacity": 250,
        "address": "3-4 Dock Rd, Limerick",
        "location": {"lat": 52.6608, "lng": -8.6301},
    },
    {
        "name": "The White House",
        "type": "Pub",
        "capacity": 150,
        "address": "52 O'Connell St, Limerick",
        "location": {"lat": 52.6611, "lng": -8.6268},
    },
    {
        "name": "Nancy Blake's",
        "type": "Pub",
        "capacity": 200,
        "address": "19 Upper Denmark St, Limerick",
        "location": {"lat": 52.6648, "lng": -8.6252},
    },
    {
        "name": "Tom Collins",
        "type": "Pub",
        "capacity": 120,
        "address": "54 Cecil St, Limerick",
        "location": {"lat": 52.6619, "lng": -8.6266},
    },
    {
        "name": "The Curragower Bar",
        "type": "Pub",
        "capacity": 140,
        "address": "Clancy Strand, Limerick",
        "location": {"lat": 52.6659, "lng": -8.6278},
    },
    {
        "name": "Mickey Martin's",
        "type": "Pub",
        "capacity": 100,
        "address": "9 Denmark St, Limerick",
        "location": {"lat": 52.6651, "lng": -8.6280},
    },
    # ----- Restaurants / Cafes -----
    {
        "name": "Cornstore Restaurant",
        "type": "Restaurant",
        "capacity": 120,
        "address": "19 Thomas St, Limerick",
        "location": {"lat": 52.6644, "lng": -8.6235},
    },
    {
        "name": "Hook & Ladder",
        "type": "Cafe",
        "capacity": 80,
        "address": "7 Sarsfield St, Limerick",
        "location": {"lat": 52.6638, "lng": -8.6262},
    },
    {
        "name": "Sage Cafe",
        "type": "Cafe",
        "capacity": 60,
        "address": "67 Catherine St, Limerick",
        "location": {"lat": 52.6628, "lng": -8.6258},
    },
    {
        "name": "Freddy's Bistro",
        "type": "Restaurant",
        "capacity": 70,
        "address": "Theatre Lane, Lower Mallow St, Limerick",
        "location": {"lat": 52.6618, "lng": -8.6286},
    },
    {
        "name": "La Cucina",
        "type": "Restaurant",
        "capacity": 90,
        "address": "Henry St, Limerick",
        "location": {"lat": 52.6632, "lng": -8.6277},
    },
    {
        "name": "Canteen",
        "type": "Restaurant",
        "capacity": 70,
        "address": "81 O'Connell St, Limerick",
        "location": {"lat": 52.6605, "lng": -8.6265},
    },
    {
        "name": "The Wild Onion Cafe",
        "type": "Cafe",
        "capacity": 60,
        "address": "Cornmarket Row, Limerick",
        "location": {"lat": 52.6637, "lng": -8.6240},
    },
]


def slugify(value: str) -> str:
    """Turn a human name like "The Locke Bar" into "the-locke-bar".

    The result is used as the Firestore document ID so that reseeding
    the same venue overwrites the original document instead of creating
    a duplicate.
    """
    value = value.lower()
    value = re.sub(r"[^a-z0-9]+", "-", value)
    return value.strip("-")


def status_from_occupancy(occ: int) -> str:
    """Map a 0-100 occupancy percentage to the app's status label.

    The thresholds match the ones used on the frontend so seeded data
    renders with exactly the same colours as live data.
    """
    if occ < 40:
        return "Quiet"
    if occ < 70:
        return "Moderate"
    if occ < 90:
        return "Busy"
    return "Full"


def init_db():
    """Initialise the Firebase Admin SDK and return a Firestore client.

    Shares a service-account key with `app.py` so a single credentials
    file is enough to run either tool. Exits with a helpful message if
    the key is missing, rather than crashing later with a less obvious
    error from the SDK.
    """
    if not os.path.exists(SERVICE_ACCOUNT):
        print(f"[ERROR] Service account not found at '{SERVICE_ACCOUNT}'.")
        print("        Place your Firebase Admin key at backend/serviceAccountKey.json")
        print("        or set GOOGLE_APPLICATION_CREDENTIALS before running.")
        sys.exit(1)

    if not firebase_admin._apps:  # type: ignore[attr-defined]
        cred = credentials.Certificate(SERVICE_ACCOUNT)
        firebase_admin.initialize_app(cred)
    return firestore.client()


def seed(db, randomize: bool) -> None:
    """Upsert every venue in `VENUES` and prune stale seeded docs.

    The flow is:
      1. For each venue, write/overwrite a document whose ID is the
         slugified name. `merge=True` means we never clobber fields
         (like `owner_uid`) that the app may have set after seeding.
      2. Query every document tagged with `SEED_TAG` and delete any
         that aren't in the current `VENUES` list. This keeps the
         database in sync with whatever the developer has typed into
         the list at the top of the file.
    """
    col = db.collection("venues")
    server_ts = firestore.SERVER_TIMESTAMP
    wrote = 0

    target_ids = set()

    for v in VENUES:
        doc_id = f"limerick-{slugify(v['name'])}"
        target_ids.add(doc_id)

        if randomize:
            occupancy = random.randint(5, 95)
        else:
            # Deterministic but varied occupancy so the map gets a mix of
            # colours on first seed. Uses a hash of the slug so the same
            # venue stays at the same occupancy across runs.
            occupancy = (sum(ord(c) for c in doc_id) * 7) % 95 + 5

        current_checkins = max(0, round(v["capacity"] * occupancy / 100))

        payload = {
            "name": v["name"],
            "type": v["type"],
            "address": v["address"],
            "capacity": v["capacity"],
            "location": v["location"],
            "current_checkins": current_checkins,
            "occupancy": occupancy,
            "status": status_from_occupancy(occupancy),
            "owner_uid": None,
            "seed_tag": SEED_TAG,
            "created_at": server_ts,
            "last_updated": server_ts,
        }

        col.document(doc_id).set(payload, merge=True)
        wrote += 1
        print(f"  [OK] {doc_id:<40} occ={occupancy:>2}%  ({payload['status']})")

    # Remove any previously-seeded venues that aren't in the current list,
    # so editing VENUES produces a deterministic end state.
    removed = 0
    stale_docs = col.where("seed_tag", "==", SEED_TAG).stream()
    for doc in stale_docs:
        if doc.id not in target_ids:
            doc.reference.delete()
            removed += 1
            print(f"  [DEL] {doc.id}  (not in current seed list)")

    summary = f"Done. Upserted {wrote} Limerick venue(s)"
    if removed:
        summary += f", removed {removed} stale seed doc(s)"
    print(f"\n{summary}.")


def clean(db) -> None:
    """Delete every venue tagged with `SEED_TAG`.

    Used by `--clean` to wipe development data without touching real
    venues that were created through the app UI.
    """
    col = db.collection("venues")
    query = col.where("seed_tag", "==", SEED_TAG)
    docs = list(query.stream())
    for doc in docs:
        doc.reference.delete()
        print(f"  [DEL] {doc.id}")
    print(f"\nDone. Removed {len(docs)} seeded venue(s).")


def main() -> None:
    """Entry point: parse CLI flags and dispatch to seed() or clean()."""
    parser = argparse.ArgumentParser(description="Seed Limerick venues for dev.")
    parser.add_argument(
        "--clean",
        action="store_true",
        help=f"Remove every venue tagged with seed_tag='{SEED_TAG}'.",
    )
    parser.add_argument(
        "--randomize",
        action="store_true",
        help="Randomise occupancy instead of using deterministic values.",
    )
    args = parser.parse_args()

    db = init_db()

    if args.clean:
        clean(db)
    else:
        seed(db, randomize=args.randomize)


if __name__ == "__main__":
    main()
