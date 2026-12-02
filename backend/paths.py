"""Location of the ignored .demo folder that holds prepared inputs and experiment data."""
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def demo_dir(root=ROOT) -> Path:
    """Return <root>/.demo, or PIERCE_DEMO_DIR for this checkout when it is set.

    Git worktrees set PIERCE_DEMO_DIR to the main checkout's .demo so the prepared
    data is shared instead of copied. Other roots (such as test directories) are
    never redirected. Worker logs (.demo/runs) and verification output stay in the
    checkout itself.
    """
    root = Path(root)
    override = os.environ.get('PIERCE_DEMO_DIR')
    if override and root.resolve() == ROOT:
        return Path(override)
    return root / '.demo'
