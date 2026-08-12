import requests
import json
import time

# SSE strictly validates the Referer header. Without it, you get 403 or 404.
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Referer": "http://www.sse.com.cn/",
    "Accept": "*/*"
}

def test_sse_endpoints(stock_code="600519"):
    print(f"=== Starting Shanghai Stock Exchange (SSE) API Test for: {stock_code} ===\n")

    # ---------------------------------------------------------
    # 1. Fetch Latest Announcements (queryLatestMsgShow.do)
    # ---------------------------------------------------------
    print("Test 1: Querying latest announcements...")
    # This endpoint is commonly used by the SSE disclosure page
    query_url = "http://query.sse.com.cn/infodisplay/queryLatestMsgShow.do"
    
    params = {
        "productId": stock_code,
        "isNew": "true",
        "method": "getLatestMsgShow",
        "pageHelp.pageSize": "5",
        "pageHelp.pageNo": "1",
        "pageHelp.beginPage": "1",
        "pageHelp.cacheSize": "1",
        "pageHelp.endPage": "5",
        "_": int(time.time() * 1000) # Timestamp to prevent caching
    }
    
    try:
        # Note: SSE API often expects GET with these params
        response = requests.get(query_url, headers=HEADERS, params=params, timeout=10)
        
        # If GET returns 404, SSE might have shifted to POST or a different route
        if response.status_code == 404:
            print("  ! Direct API returned 404. SSE APIs are highly dynamic and often session-bound.")
            print("  ! Trying alternative general query endpoint...")
            # Fallback to a broader query if specific one fails
            query_url = "http://query.sse.com.cn/commonQuery.do"
            params = {
                "isPagination": "true",
                "sqlId": "COMMON_SSE_ZQPZ_GPLB_MCJS_SSGS_L",
                "stockType": "1",
                "pageHelp.pageSize": "5"
            }
            response = requests.get(query_url, headers=HEADERS, params=params, timeout=10)

        response.raise_for_status()
        data = response.json()
        
        # The structure can vary based on the sqlId/method used
        result_list = data.get("result", []) or data.get("pageHelp", {}).get("data", [])
        
        if not result_list:
            print("  ✓ Connected, but no data returned for this specific query.")
            print("    (This is common if the stock has no recent filings or the sqlId changed.)\n")
        else:
            print(f"  ✓ Successfully retrieved {len(result_list)} items.")
            for idx, item in enumerate(result_list, 1):
                # SSE fields are often like 'TITLE', 'URL', 'SSECode'
                title = item.get('TITLE') or item.get('FULL_TITLE') or item.get('zwjc') or "No Title"
                print(f"    {idx}. {title}")
        
    except Exception as e:
        print(f"  ✗ Failed to query SSE API: {e}")

    # ---------------------------------------------------------
    # 2. Construction of Static PDF Links
    # ---------------------------------------------------------
    print("\nTest 2: Verifying SSE Static Content Host...")
    # SSE documents are hosted on static.sse.com.cn
    static_url = "http://static.sse.com.cn/"
    try:
        resp = requests.head(static_url, headers=HEADERS, timeout=5)
        if resp.status_code < 400:
            print(f"  ✓ SSE Static server is reachable (Status: {resp.status_code}).")
        else:
            print(f"  ✗ SSE Static server returned status: {resp.status_code}")
    except Exception as e:
        print(f"  ✗ Could not reach SSE static server: {e}")

    print("\nNote: SSE implements aggressive bot detection. For robust data extraction,")
    print("browser automation (Playwright) or the local Sina tools are recommended.")

if __name__ == "__main__":
    # Test with Moutai (600519)
    test_sse_endpoints("600519")
