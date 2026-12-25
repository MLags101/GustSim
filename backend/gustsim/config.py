import os
from pathlib import Path

DATA = Path(os.environ.get("GUSTSIM_DATA", "data")).resolve()
FOAM_VERSION = "2606"
MAX_UPLOAD = 100 * 1024 * 1024
# The results lane (ParaView) runs beside the solver and has its own ceiling.
POST_MEMORY_GB = float(os.environ.get("GUSTSIM_POST_MEMORY_GB", "4"))


def available_gb(meminfo=Path("/proc/meminfo"), cgroup=Path("/sys/fs/cgroup/memory.max")):
    """Memory this process could ever get: the machine's (or the Docker VM's) and the container's
    limit, whichever is smaller. None when neither can be read (native Windows development)."""
    found = []
    try:
        found += [int(line.split()[1])/1024**2 for line in meminfo.read_text().splitlines() if line.startswith("MemTotal:")]
    except (OSError, ValueError, IndexError):
        pass
    try:
        text = cgroup.read_text().strip()
        # The API and CAD containers have small limits of their own that say nothing about the worker.
        if text.isdigit() and os.environ.get("GUSTSIM_WORKER_LANES"):
            found.append(int(text)/1024**3)
    except OSError:
        pass
    return min(found) if found else None


def memory_ceiling(configured, available, post):
    """The mesher and solver ceiling: the configured value, lowered to what is really there after
    the results lane and 1 GB for the system, so GustSim stops a job before the kernel kills it."""
    if available is None:
        return configured
    return round(max(2.0, min(configured, available - post - 1)), 1)


MEMORY_GB = memory_ceiling(float(os.environ.get("GUSTSIM_MEMORY_GB", "20")), available_gb(), POST_MEMORY_GB)

def initialize():
    for name in ("geometry", "runs", "exports"):
        (DATA / name).mkdir(parents=True, exist_ok=True)
