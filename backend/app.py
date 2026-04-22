"""
HotSpot - Flask Backend API
===========================

Role in the architecture
------------------------
The live HotSpot frontend talks to Cloud Firestore directly through the
Firebase Web SDK (see `frontend/api.js`). Firestore security rules handle
authorisation, and real-time listeners push updates to connected clients
without an intermediate server.

This Flask app is a secondary, server-side interface that uses the
Firebase Admin SDK (which bypasses security rules) to expose the same
data over REST. It is useful for:

  * Internal tooling / admin scripts that should not run in a browser.
  * Third-party integrations that need a stable HTTP contract.
  * Bulk analytics queries where Firestore's pay-per-read model makes
    a cached REST layer cheaper.

Key design decisions
--------------------
  * CORS is enabled globally so the SPA (served from a different origin
    in development) can hit these endpoints.
  * `flask_limiter` applies per-IP rate limits to guard against abuse of
    the write endpoints.
  * All responses go through `success_response`/`error_response` so that
    clients always get a consistent `{success, data, message}` or
    `{error}` envelope.
  * Input is validated before touching Firestore so bad data never
    reaches the database.
"""
from flask import Flask, jsonify, request
from flask_cors import CORS
from flask_limiter import Limiter
from flask_limiter.util import get_remote_address
import firebase_admin
from firebase_admin import credentials, firestore
from datetime import datetime, timedelta
import os
import re
from typing import Dict, List, Optional

app = Flask(__name__)
# CORS lets the SPA (served from a different port during development)
# call these endpoints without hitting the browser's same-origin policy.
CORS(app)

# Global rate limits. `get_remote_address` keys each bucket by the client's
# IP so one noisy user can't exhaust the quota for everyone else.
# In-memory storage is fine for a single-process FYP demo; a production
# deployment would switch to a Redis-backed storage URI.
limiter = Limiter(
    app=app,
    key_func=get_remote_address,
    default_limits=["200 per day", "50 per hour"],
    storage_uri="memory://"
)

# ----- Firebase Admin SDK bootstrap -----
# The Admin SDK is privileged (it bypasses Firestore security rules), so the
# credentials file must live outside version control. The path defaults to
# `serviceAccountKey.json` in this folder but can be overridden with the
# standard GOOGLE_APPLICATION_CREDENTIALS env var.
SERVICE_ACCOUNT = os.getenv('GOOGLE_APPLICATION_CREDENTIALS', 'serviceAccountKey.json')
db = None  # Firestore client; stays None if credentials are missing.

if os.path.exists(SERVICE_ACCOUNT):
    try:
        cred = credentials.Certificate(SERVICE_ACCOUNT)
        firebase_admin.initialize_app(cred)
        db = firestore.client()
        print("[OK] Firebase Admin SDK initialized successfully")
    except Exception as e:
        print(f"[WARN] Failed to initialize Firebase Admin SDK: {e}")
        print("   Some endpoints will return errors. Check your serviceAccountKey.json")
else:
    print("[WARN] serviceAccountKey.json not found")
    print("   Set GOOGLE_APPLICATION_CREDENTIALS environment variable or place file in backend/")

# ========== Helper Functions ==========

def require_db():
    """Guard used at the top of every endpoint.

    If the Admin SDK didn't initialise (missing / invalid service
    account), raising here short-circuits to the generic 500 handler
    instead of crashing with an AttributeError further down.
    """
    if not db:
        raise Exception('Firebase Admin SDK not configured. Check serviceAccountKey.json')

def error_response(message: str, status_code: int = 500):
    """Return a uniform `{"error": ...}` JSON body with the given status."""
    return jsonify({'error': message}), status_code

def success_response(data: Dict, message: Optional[str] = None):
    """Return a uniform `{"success": true, "data": ..., "message": ...}` body.

    Keeping one shape for every success lets the frontend parse
    responses with a single helper rather than special-casing each
    endpoint.
    """
    response = {'success': True, 'data': data}
    if message:
        response['message'] = message
    return jsonify(response)

# ========== Input Validation ==========

def validate_venue_data(data: Dict, is_update: bool = False) -> tuple[bool, Optional[str]]:
    """Validate the payload sent to the create/update venue endpoints.

    The same function is used for both creations and updates; when
    `is_update` is True we only require *some* valid field, whereas a
    creation must include `name`, `location` and `capacity`. Returning
    `(is_valid, error_message)` lets the caller forward a human-friendly
    message straight into the 400 response.
    """
    if not isinstance(data, dict):
        return False, "Invalid data format"
    
    if not is_update:
        # Required fields for creation
        required = ['name', 'location', 'capacity']
        for field in required:
            if field not in data:
                return False, f"Missing required field: {field}"
    else:
        # At least one field should be present for update
        allowed_fields = ['name', 'type', 'location', 'capacity']
        if not any(field in data for field in allowed_fields):
            return False, "At least one field must be provided for update"
    
    # Validate name
    if 'name' in data:
        if not isinstance(data['name'], str) or len(data['name'].strip()) == 0:
            return False, "Name must be a non-empty string"
        if len(data['name']) > 200:
            return False, "Name must be less than 200 characters"
    
    # Validate location
    if 'location' in data:
        if not isinstance(data['location'], dict):
            return False, "Location must be an object with lat and lng"
        if 'lat' not in data['location'] or 'lng' not in data['location']:
            return False, "Location must contain both lat and lng"
        try:
            lat = float(data['location']['lat'])
            lng = float(data['location']['lng'])
            if not (-90 <= lat <= 90):
                return False, "Latitude must be between -90 and 90"
            if not (-180 <= lng <= 180):
                return False, "Longitude must be between -180 and 180"
        except (ValueError, TypeError):
            return False, "Latitude and longitude must be valid numbers"
    
    # Validate capacity
    if 'capacity' in data:
        try:
            capacity = int(data['capacity'])
            if capacity <= 0:
                return False, "Capacity must be a positive integer"
            if capacity > 100000:
                return False, "Capacity must be less than 100,000"
        except (ValueError, TypeError):
            return False, "Capacity must be a valid integer"
    
    # Validate type
    if 'type' in data:
        if not isinstance(data['type'], str):
            return False, "Type must be a string"
        if len(data['type']) > 50:
            return False, "Type must be less than 50 characters"
    
    return True, None

def validate_user_id(user_id: str) -> tuple[bool, Optional[str]]:
    """Validate user ID format."""
    if not user_id or not isinstance(user_id, str):
        return False, "User ID must be a non-empty string"
    if len(user_id) > 128:
        return False, "User ID is too long"
    # Firebase user IDs are alphanumeric with some special chars
    if not re.match(r'^[a-zA-Z0-9_-]+$', user_id):
        return False, "Invalid user ID format"
    return True, None

def validate_venue_id(venue_id: str) -> tuple[bool, Optional[str]]:
    """Validate venue ID format."""
    if not venue_id or not isinstance(venue_id, str):
        return False, "Venue ID must be a non-empty string"
    if len(venue_id) > 128:
        return False, "Venue ID is too long"
    return True, None

# ========== Health & Status ==========

@app.route('/health', methods=['GET'])
def health():
    """Health check endpoint."""
    return jsonify({
        'status': 'ok',
        'timestamp': datetime.utcnow().isoformat(),
        'firebase_configured': db is not None
    })

@app.route('/', methods=['GET'])
def index():
    """API information endpoint."""
    return jsonify({
        'name': 'HotSpot API',
        'version': '1.0.0',
        'endpoints': {
            'health': '/health',
            'venues': {
                'list': 'GET /api/venues',
                'get': 'GET /api/venues/<venue_id>',
                'create': 'POST /api/venues',
                'update': 'PUT /api/venues/<venue_id>',
                'delete': 'DELETE /api/venues/<venue_id>'
            },
            'analytics': {
                'summary': 'GET /api/analytics/summary',
                'trends': 'GET /api/analytics/trends?days=7',
                'top_venues': 'GET /api/analytics/top_venues?limit=10'
            },
            'users': {
                'list': 'GET /api/users',
                'get': 'GET /api/users/<user_id>'
            },
            'sample': 'GET /update_sample'
        }
    })

# ========== Venue Management ==========

@app.route('/api/venues', methods=['GET'])
def get_venues():
    """Return every venue in the `venues` collection.

    The frontend normally subscribes to venues via Firestore's real-time
    listener, so this endpoint is primarily a convenience for external
    consumers (e.g. monitoring dashboards).
    """
    try:
        require_db()
        venues_ref = db.collection('venues')
        venues = []
        
        for doc in venues_ref.stream():
            venue_data = doc.to_dict()
            venue_data['id'] = doc.id
            venues.append(venue_data)
        
        return success_response({'venues': venues, 'count': len(venues)})
    except Exception as e:
        return error_response(str(e), 500)

@app.route('/api/venues/<venue_id>', methods=['GET'])
def get_venue(venue_id: str):
    """Get a specific venue by ID."""
    try:
        require_db()
        
        # Validate venue ID
        is_valid, error_msg = validate_venue_id(venue_id)
        if not is_valid:
            return error_response(error_msg, 400)
        
        venue_ref = db.collection('venues').document(venue_id)
        venue_doc = venue_ref.get()
        
        if not venue_doc.exists:
            return error_response(f'Venue {venue_id} not found', 404)
        
        venue_data = venue_doc.to_dict()
        venue_data['id'] = venue_id
        return success_response({'venue': venue_data})
    except Exception as e:
        return error_response(str(e), 500)

@app.route('/api/venues', methods=['POST'])
@limiter.limit("10 per minute")
def create_venue():
    """Create a new venue document.

    Writes are rate-limited to 10/min/IP because this is the most
    abuse-prone endpoint: an attacker could otherwise flood Firestore
    with junk documents. `firestore.SERVER_TIMESTAMP` is used instead of
    the client clock so the `created_at` field is consistent regardless
    of skew.
    """
    try:
        require_db()
        
        if not request.is_json:
            return error_response('Request must be JSON', 400)
        
        data = request.get_json()
        if not data:
            return error_response('Request body cannot be empty', 400)
        
        # Validate data
        is_valid, error_msg = validate_venue_data(data, is_update=False)
        if not is_valid:
            return error_response(error_msg, 400)
        
        # Create venue document
        venue_data = {
            'name': data['name'].strip(),
            'type': data.get('type', 'venue').strip(),
            'location': {
                'lat': float(data['location']['lat']),
                'lng': float(data['location']['lng'])
            },
            'capacity': int(data['capacity']),
            'occupancy': 0,
            'current_checkins': 0,
            'status': 'Quiet',
            'created_at': firestore.SERVER_TIMESTAMP,
            'last_updated': firestore.SERVER_TIMESTAMP
        }
        
        venue_ref = db.collection('venues').document()
        venue_ref.set(venue_data)
        
        venue_data['id'] = venue_ref.id
        return success_response({'venue': venue_data}, 'Venue created successfully'), 201
    except ValueError as e:
        return error_response(f'Invalid data format: {str(e)}', 400)
    except Exception as e:
        return error_response(str(e), 500)

@app.route('/api/venues/<venue_id>', methods=['PUT'])
@limiter.limit("20 per minute")
def update_venue(venue_id: str):
    """Update an existing venue."""
    try:
        require_db()
        
        # Validate venue ID
        is_valid, error_msg = validate_venue_id(venue_id)
        if not is_valid:
            return error_response(error_msg, 400)
        
        if not request.is_json:
            return error_response('Request must be JSON', 400)
        
        data = request.get_json()
        if not data:
            return error_response('Request body cannot be empty', 400)
        
        # Validate data
        is_valid, error_msg = validate_venue_data(data, is_update=True)
        if not is_valid:
            return error_response(error_msg, 400)
        
        venue_ref = db.collection('venues').document(venue_id)
        venue_doc = venue_ref.get()
        
        if not venue_doc.exists:
            return error_response(f'Venue {venue_id} not found', 404)
        
        # Build update data (only include provided fields)
        update_data = {'last_updated': firestore.SERVER_TIMESTAMP}
        
        allowed_fields = ['name', 'type', 'location', 'capacity']
        for field in allowed_fields:
            if field in data:
                if field == 'location' and ('lat' in data['location'] or 'lng' in data['location']):
                    update_data['location'] = {
                        'lat': float(data['location'].get('lat', venue_doc.to_dict().get('location', {}).get('lat', 0))),
                        'lng': float(data['location'].get('lng', venue_doc.to_dict().get('location', {}).get('lng', 0)))
                    }
                elif field == 'capacity':
                    update_data[field] = int(data[field])
                else:
                    update_data[field] = data[field]
        
        venue_ref.update(update_data)
        
        # Return updated venue
        updated_doc = venue_ref.get()
        updated_data = updated_doc.to_dict()
        updated_data['id'] = venue_id
        
        return success_response({'venue': updated_data}, 'Venue updated successfully')
    except ValueError as e:
        return error_response(f'Invalid data format: {str(e)}', 400)
    except Exception as e:
        return error_response(str(e), 500)

@app.route('/api/venues/<venue_id>', methods=['DELETE'])
def delete_venue(venue_id: str):
    """Delete a venue."""
    try:
        require_db()
        venue_ref = db.collection('venues').document(venue_id)
        venue_doc = venue_ref.get()
        
        if not venue_doc.exists:
            return error_response(f'Venue {venue_id} not found', 404)
        
        venue_ref.delete()
        return success_response({'venue_id': venue_id}, 'Venue deleted successfully')
    except Exception as e:
        return error_response(str(e), 500)

# ========== Analytics ==========

@app.route('/api/analytics/summary', methods=['GET'])
def analytics_summary():
    """Aggregate dashboard figures across venues, check-ins and users.

    Firestore cannot compute aggregates server-side in its free tier, so
    we stream the collections and reduce in Python. This is fine for the
    FYP dataset but would need a scheduled Cloud Function writing pre-
    aggregated counts for production-scale data.
    """
    try:
        require_db()
        
        # Get venues
        venues_ref = db.collection('venues')
        venues_count = len(list(venues_ref.stream()))
        
        # Get total check-ins
        checkins_ref = db.collection('checkins')
        total_checkins = len(list(checkins_ref.stream()))
        
        # Get active check-ins
        active_checkins_ref = checkins_ref.where('checked_out', '==', False)
        active_checkins = len(list(active_checkins_ref.stream()))
        
        # Get users
        users_ref = db.collection('users')
        users_count = len(list(users_ref.stream()))
        
        # Calculate average occupancy
        venues = list(venues_ref.stream())
        total_occupancy = sum(doc.to_dict().get('occupancy', 0) for doc in venues)
        avg_occupancy = total_occupancy / venues_count if venues_count > 0 else 0
        
        # Find busiest venue
        busiest_venue = None
        max_occupancy = 0
        for venue_doc in venues:
            venue_data = venue_doc.to_dict()
            occupancy = venue_data.get('occupancy', 0)
            if occupancy > max_occupancy:
                max_occupancy = occupancy
                busiest_venue = {
                    'id': venue_doc.id,
                    'name': venue_data.get('name', 'Unknown'),
                    'occupancy': occupancy
                }
        
        return success_response({
            'venues': {
                'total': venues_count,
                'average_occupancy': round(avg_occupancy, 2),
                'busiest': busiest_venue
            },
            'checkins': {
                'total': total_checkins,
                'active': active_checkins
            },
            'users': {
                'total': users_count
            },
            'timestamp': datetime.utcnow().isoformat()
        })
    except Exception as e:
        return error_response(str(e), 500)

@app.route('/api/analytics/trends', methods=['GET'])
@limiter.limit("30 per minute")
def analytics_trends():
    """Return per-day check-in/check-out totals for the last `days` days.

    Accepts `?days=N` (default 7, clamped 1-365). The response is a list
    of `{date, checkins, checkouts}` objects sorted chronologically,
    which is directly consumable by Chart.js on the frontend.
    """
    try:
        require_db()
        
        try:
            days = int(request.args.get('days', 7))
        except (ValueError, TypeError):
            return error_response('Days must be a valid integer', 400)
        
        if days < 1 or days > 365:
            return error_response('Days must be between 1 and 365', 400)
        
        cutoff_date = datetime.utcnow() - timedelta(days=days)
        
        # Get check-ins within the time period
        checkins_ref = db.collection('checkins')
        checkins = list(checkins_ref.stream())
        
        # Group by date
        daily_stats = {}
        for checkin_doc in checkins:
            checkin_data = checkin_doc.to_dict()
            timestamp = checkin_data.get('timestamp')
            
            if timestamp:
                # Convert Firestore timestamp to datetime
                if hasattr(timestamp, 'timestamp'):
                    checkin_date = datetime.fromtimestamp(timestamp.timestamp())
                else:
                    checkin_date = timestamp
                
                if checkin_date >= cutoff_date:
                    date_key = checkin_date.date().isoformat()
                    if date_key not in daily_stats:
                        daily_stats[date_key] = {
                            'date': date_key,
                            'checkins': 0,
                            'checkouts': 0
                        }
                    
                    if checkin_data.get('checked_out', False):
                        daily_stats[date_key]['checkouts'] += 1
                    else:
                        daily_stats[date_key]['checkins'] += 1
        
        trends = sorted(daily_stats.values(), key=lambda x: x['date'])
        
        return success_response({
            'days': days,
            'trends': trends,
            'summary': {
                'total_checkins': sum(t['checkins'] for t in trends),
                'total_checkouts': sum(t['checkouts'] for t in trends)
            }
        })
    except ValueError as e:
        return error_response(f'Invalid parameter: {str(e)}', 400)
    except Exception as e:
        return error_response(str(e), 500)

@app.route('/api/analytics/top_venues', methods=['GET'])
@limiter.limit("30 per minute")
def analytics_top_venues():
    """Get top venues by occupancy or check-ins."""
    try:
        require_db()
        
        try:
            limit_param = int(request.args.get('limit', 10))
        except (ValueError, TypeError):
            return error_response('Limit must be a valid integer', 400)
        
        if limit_param < 1 or limit_param > 50:
            return error_response('Limit must be between 1 and 50', 400)
        
        sort_by = request.args.get('sort_by', 'occupancy')  # 'occupancy' or 'checkins'
        if sort_by not in ['occupancy', 'checkins']:
            return error_response("sort_by must be 'occupancy' or 'checkins'", 400)
        
        venues_ref = db.collection('venues')
        venues = []
        
        for venue_doc in venues_ref.stream():
            venue_data = venue_doc.to_dict()
            venue_data['id'] = venue_doc.id
            venues.append(venue_data)
        
        # Sort venues
        if sort_by == 'checkins':
            venues.sort(key=lambda x: x.get('current_checkins', 0), reverse=True)
        else:
            venues.sort(key=lambda x: x.get('occupancy', 0), reverse=True)
        
        top_venues = venues[:limit_param]
        
        return success_response({
            'venues': top_venues,
            'sort_by': sort_by,
            'limit': limit_param
        })
    except ValueError as e:
        return error_response(f'Invalid parameter: {str(e)}', 400)
    except Exception as e:
        return error_response(str(e), 500)

# ========== User Management ==========

@app.route('/api/users', methods=['GET'])
def get_users():
    """List all registered users.

    Emails are stripped from the response because the list view is
    meant for public/aggregate use — a separate `/api/users/<id>`
    endpoint returns the full document for callers that actually need
    it.
    """
    try:
        require_db()
        users_ref = db.collection('users')
        users = []
        
        for doc in users_ref.stream():
            user_data = doc.to_dict()
            user_data['id'] = doc.id
            # Don't expose sensitive information in list view
            user_data.pop('email', None)
            users.append(user_data)
        
        return success_response({'users': users, 'count': len(users)})
    except Exception as e:
        return error_response(str(e), 500)

@app.route('/api/users/<user_id>', methods=['GET'])
def get_user(user_id: str):
    """Get a specific user by ID."""
    try:
        require_db()
        
        # Validate user ID
        is_valid, error_msg = validate_user_id(user_id)
        if not is_valid:
            return error_response(error_msg, 400)
        
        user_ref = db.collection('users').document(user_id)
        user_doc = user_ref.get()
        
        if not user_doc.exists:
            return error_response(f'User {user_id} not found', 404)
        
        user_data = user_doc.to_dict()
        user_data['id'] = user_id
        return success_response({'user': user_data})
    except Exception as e:
        return error_response(str(e), 500)

# ========== Sample Data ==========

@app.route('/update_sample', methods=['GET'])
def update_sample():
    """Idempotently create/refresh a fixed `sample_venue` document.

    Handy during development: hitting this URL guarantees there's at
    least one venue in Firestore to work against without needing to run
    the bigger `seed_venues.py` script.
    """
    try:
        require_db()
        sample_ref = db.collection('venues').document('sample_venue')
        sample_ref.set({
            'name': 'Sample Venue',
            'type': 'pub',
            'location': {'lat': 53.3498, 'lng': -6.2603},
            'capacity': 100,
            'occupancy': 12,
            'current_checkins': 12,
            'status': 'Quiet',
            'last_updated': firestore.SERVER_TIMESTAMP
        }, merge=True)
        
        return success_response({
            'venue_id': 'sample_venue',
            'message': 'Sample venue created/updated'
        })
    except Exception as e:
        return error_response(str(e), 500)

# ========== Error Handlers ==========

@app.errorhandler(404)
def not_found(error):
    return error_response('Endpoint not found', 404)

@app.errorhandler(405)
def method_not_allowed(error):
    return error_response('Method not allowed', 405)

@app.errorhandler(500)
def internal_error(error):
    return error_response('Internal server error', 500)

if __name__ == '__main__':
    port = int(os.getenv('PORT', 5000))
    debug = os.getenv('FLASK_DEBUG', 'False').lower() == 'true'
    print(f"Starting HotSpot API on port {port}")
    print(f"Debug mode: {debug}")
    print(f"API docs: http://localhost:{port}/")
    app.run(port=port, debug=debug, host='0.0.0.0')
