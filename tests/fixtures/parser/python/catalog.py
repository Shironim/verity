from .helpers import normalize


def canonicalize(value):
    return value


def annotated(value: canonicalize):
    return canonicalize(value)


def defaulted(value=canonicalize):
    return canonicalize(value)


def imported_shadow():
    from .helpers import canonicalize
    return canonicalize('value')


def search_items(items, query):
    return normalize(query)


def shadowed(normalize):
    return normalize()


def missing_target():
    return unknown_function()


def duplicated():
    return 'first'


def duplicated():
    return 'second'


def ambiguous_target():
    return duplicated()


class Catalog:
    def lookup(self, key):
        return self._normalize(key)

    def _normalize(self, key):
        return key.strip()

    def dynamic_dispatch(self, target):
        return target.run()

    @staticmethod
    def static_misleading(self):
        return self._normalize()


async def load_items(source):
    return await source.load()
