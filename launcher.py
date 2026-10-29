"""Entry point for the packaged Windows app."""
import os
import socket
import sys
import threading
import time
import traceback
import webbrowser

PORT = 8080


def log_path() -> str:
    d = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "VideoScraper")
    os.makedirs(d, exist_ok=True)
    return os.path.join(d, "error.log")


def lan_ip() -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))
        return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"
    finally:
        s.close()


def port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        return s.connect_ex(("127.0.0.1", port)) == 0


def open_browser():
    time.sleep(1.5)
    webbrowser.open(f"http://127.0.0.1:{PORT}")


def main():
    if port_in_use(PORT):
        print(f"Port {PORT} is already in use (Video Scraper may already be running).")
        print("Opening the browser...")
        webbrowser.open(f"http://127.0.0.1:{PORT}")
        time.sleep(4)
        return

    from app import app  # imported here so import errors get caught and shown

    print("Video Scraper is running.")
    print(f"  This PC:        http://127.0.0.1:{PORT}")
    print(f"  Other devices:  http://{lan_ip()}:{PORT}")
    print("Close this window to stop the server.\n")

    threading.Thread(target=open_browser, daemon=True).start()
    app.run(host="0.0.0.0", port=PORT, debug=False, threaded=True)


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        err = traceback.format_exc()
        print("\nVideo Scraper failed to start:\n")
        print(err)
        try:
            with open(log_path(), "a", encoding="utf-8") as f:
                f.write(time.strftime("[%Y-%m-%d %H:%M:%S]\n") + err + "\n")
            print(f"(Also saved to {log_path()})")
        except Exception:
            pass
        input("\nPress Enter to close...")
        sys.exit(1)
