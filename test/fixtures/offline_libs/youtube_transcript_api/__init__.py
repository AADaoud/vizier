"""Test stand-in for youtube-transcript-api whose every request fails to connect."""


class ProxyError(Exception):
    """Named like the requests/urllib3 proxy errors."""


class YouTubeTranscriptApi:
    def fetch(self, video_id, **_):
        if video_id == 'nosubs':
            raise RuntimeError('Subtitles are disabled for this video')
        raise ProxyError("HTTPSConnectionPool(host='www.youtube.com', port=443): Max retries exceeded")
