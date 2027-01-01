# shellcheck shell=bash
# The paths gitleaks' default rules never look at, as one extended regular expression. Sourced by
# forbidden-paths.sh, which refuses them, and by secret-scan.sh, which reads the ones in the history.
# Copied from the global allowlist of gitleaks v8.30.1 (config/gitleaks.toml), matched here without
# regard to case. Compare the two when GITLEAKS_VERSION moves in .github/workflows/ci-local.yml.
# shellcheck disable=SC2034 # used by the scripts that source this
gitleaks_skips='gitleaks\.toml'
gitleaks_skips+='|\.(bmp|gif|jpe?g|png|svg|tiff?|eot|[ot]tf|woff2?)$'
gitleaks_skips+='|\.(docx?|xlsx?|pdf|bin|socket|vsidx|v2|suo|wsuo|.dll|pdb|exe|gltf|gem)$'
gitleaks_skips+='|go\.(mod|sum|work(\.sum)?)$'
gitleaks_skips+='|(^|/)vendor/(modules\.txt$|(github\.com|golang\.org/x|google\.golang\.org|gopkg\.in|istio\.io|k8s\.io|sigs\.k8s\.io|bundle|ruby)(/|$))'
gitleaks_skips+='|(^|/)(gradlew(\.bat)?|gradle\.lockfile|mvnw(\.cmd)?|\.mvn/wrapper/MavenWrapperDownloader\.java)$'
gitleaks_skips+='|(^|/)(node_modules|bower_components)(/|$)'
gitleaks_skips+='|(^|/)(deno\.lock|npm-shrinkwrap\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Pipfile\.lock|poetry\.lock)$'
gitleaks_skips+='|(^|/)(angular|bootstrap|jquery(-?ui)?|plotly|swagger-?ui)[a-z0-9.-]*\.js(\.map)?$'
gitleaks_skips+='|(^|/)javascript\.json$'
gitleaks_skips+='|(^|/)(v?env|virtualenv)/lib(64)?(/|$)'
gitleaks_skips+='|(^|/)(lib(64)?/python[23](\.[0-9]+)+|python/[23](\.[0-9]+)+/lib(64)?)(/|$)'
gitleaks_skips+='|(^|/)[a-z0-9_.]+-[0-9.]+\.dist-info(/|$)'
gitleaks_skips+='|verification-metadata\.xml|Database.refactorlog'
# Each rule's own allowlist can name paths too. These are the ones that drop a token by path alone.
gitleaks_skips+='|(^|/)@octokit/auth-token/README\.md$'
