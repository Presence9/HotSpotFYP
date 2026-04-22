@echo off
echo Starting local web server...
echo.
echo Opening http://localhost:8000 in your browser...
echo Press Ctrl+C to stop the server
echo.

cd frontend

:: SPA-aware server so /dashboard, /help, etc. return index.html (not 404)
python serve_spa.py 8000 2>nul
if errorlevel 1 (
    echo WARNING: serve_spa.py failed; falling back to plain http.server ^(deep links will 404^)
    python -m http.server 8000 2>nul
    if errorlevel 1 (
        python -m SimpleHTTPServer 8000 2>nul
        if errorlevel 1 (
            echo.
            echo ERROR: Python is not installed!
            echo.
            echo Please install Python from https://www.python.org/downloads/
            echo Or use VS Code Live Server extension instead.
            echo.
            pause
        )
    )
)

