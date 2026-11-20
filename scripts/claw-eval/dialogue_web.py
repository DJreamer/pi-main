"""Start the pinned web_real service on loopback and record each actual external SERP call."""

import json
import os
from pathlib import Path
import sys
import time

import novada_serp


def main():
    source = Path(__file__).resolve().parents[2] / ".artifacts/claw-eval/upstream/mock_services/web_real"
    sys.path.insert(0, str(source))
    import search_serp
    import server
    import uvicorn

    original = search_serp.search_serp
    receipts = Path(os.environ["CLAW_SERP_RECEIPTS"])
    transport = os.environ["CLAW_SERP_TRANSPORT"]
    if transport not in ("claw-eval-get", novada_serp.TRANSPORT):
        raise ValueError("Unknown search transport.")

    def measured(**kwargs):
        if transport == novada_serp.TRANSPORT:
            language, country = search_serp._detect_language(kwargs["query"])
            return novada_serp.search(**kwargs, language=language, country=country,
                                      key=os.environ["SERP_DEV_KEY"], receipts=receipts)
        start = time.time()
        result = original(**kwargs)
        with receipts.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps({"startedAt": start, "endedAt": time.time(), "status": result["status"]}) + "\n")
        if result["status"] != 200:
            raise RuntimeError(f"External search HTTP status {result['status']}")
        return result

    search_serp.search_serp = measured
    uvicorn.run(server.app, host="127.0.0.1", port=int(os.environ["PORT"]))


if __name__ == "__main__":
    main()
