package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/url"
	"os"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

type release struct {
	Target      string `json:"target"`
	Kind        string `json:"kind"`
	Version     string `json:"version"`
	File        string `json:"file"`
	Size        int64  `json:"size"`
	SHA512      string `json:"sha512"`
	LocalPath   string `json:"local_path"`
	UpstreamURL string `json:"upstream_url"`
}

func main() {
	var r release
	if err := json.Unmarshal([]byte(os.Getenv("E2E_RELEASE")), &r); err != nil {
		panic(err)
	}
	// E2E_DSN 形如 postgres://…/postgres（维护库），E2E_DB 是目标库名：改 URL path
	u, err := url.Parse(os.Getenv("E2E_DSN"))
	if err != nil || u.Scheme == "" || u.Host == "" {
		panic("E2E_DSN 必须是 postgres://user@host:port/db 形式")
	}
	u.Path = "/" + os.Getenv("E2E_DB")
	db, err := sql.Open("pgx", u.String())
	if err != nil {
		panic(err)
	}
	defer db.Close()
	if _, err := db.ExecContext(context.Background(), `INSERT INTO agent_releases
		(target, kind, version, released_at, file, size, sha512, upstream_url, state, recommended, local_path, mirrored_at, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'mirrored', FALSE, $9, $10, $11)`, r.Target, r.Kind, r.Version, time.Now().UTC(), r.File, r.Size, r.SHA512, r.UpstreamURL, r.LocalPath, time.Now().UTC(), time.Now().UTC()); err != nil {
		panic(err)
	}
}
