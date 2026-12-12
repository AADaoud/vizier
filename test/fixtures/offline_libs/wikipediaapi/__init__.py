"""Test stand-in for wikipedia-api whose every request fails to connect."""


class Wikipedia:
    def __init__(self, user_agent, language):
        pass

    def search(self, query, **_):
        raise ConnectionError('Tunnel connection failed: 403 Forbidden')

    def page(self, title):
        raise TimeoutError('read timed out')
