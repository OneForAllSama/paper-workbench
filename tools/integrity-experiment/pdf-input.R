# The pinned image omits the API's input helper. Workbench only submits raw
# PDF uploads. Fail closed for URLs and every other format, even on redirects.
.paper_kind <- function(raw) {
  if (is.raw(raw) && length(raw) >= 5L &&
      identical(raw[seq_len(5L)], charToRaw("%PDF-"))) return("pdf")
  NA_character_
}
.private_ip <- function(ip) TRUE
.public_ips <- function(host) stop("Remote input is disabled.", call. = FALSE)
