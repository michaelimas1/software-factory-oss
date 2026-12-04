"""Back up a local Software Factory database while it is running."""
import argparse
from contextlib import closing
import os
from pathlib import Path
import sqlite3

from settings import FACTORY_HOME


def export(destination):
    source=FACTORY_HOME/'local'/'factory.sqlite'
    if not source.is_file():
        raise FileNotFoundError('Run the local factory before exporting.')
    with os.fdopen(os.open(destination,os.O_WRONLY | os.O_CREAT | os.O_EXCL,0o600),'wb'):
        pass
    try:
        with closing(sqlite3.connect(source.as_uri()+'?mode=ro',uri=True)) as live:
            with closing(sqlite3.connect(destination)) as backup:
                live.backup(backup)
    except BaseException:
        destination.unlink()
        raise


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('destination',type=Path)
    args=parser.parse_args()
    try:
        export(args.destination.expanduser())
    except (OSError,sqlite3.Error) as error:
        parser.exit(1,f'Factory export: {error}\n')
    print(f'Exported tasks, reviews, approvals, and proof to {args.destination}')
