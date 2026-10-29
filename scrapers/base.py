"""Base scraper class to standardize request handling, timeouts, and error logging."""
import logging
import httpx
from bs4 import BeautifulSoup
from urllib.parse import urljoin, urlparse

logger = logging.getLogger("scraper")

class BaseScraper:
    def __init__(self, client: httpx.Client = None, timeout: float = 20.0):
        self.client = client
        self.timeout = timeout

    def fetch(self, url: str, referer: str = None):
        """Fetch HTML with standard error handling and logging."""
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Accept-Encoding": "gzip, deflate",
        }
        if referer:
            headers["Referer"] = referer

        try:
            # Use the provided client or create a temporary one
            if self.client:
                r = self.client.get(url, headers=headers, timeout=self.timeout, follow_redirects=True)
            else:
                with httpx.Client(follow_redirects=True) as client:
                    r = client.get(url, headers=headers, timeout=self.timeout)

            r.raise_for_status()
            return r.text, str(r.url)
        except httpx.HTTPStatusError as e:
            logger.error(f"HTTP error {e.response.status_code} for {url}")
            raise
        except Exception as e:
            logger.exception(f"Unexpected error fetching {url}: {e}")
            raise

    def get_soup(self, url: str, referer: str = None):
        """Fetch and parse HTML into a BeautifulSoup object."""
        html, final_url = self.fetch(url, referer)
        return BeautifulSoup(html, "lxml"), final_url

    def absolute_url(self, base, url):
        """Ensure URL is absolute."""
        if not url:
            return None
        return urljoin(base, url.strip().strip("'\""))
