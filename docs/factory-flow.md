# How the software factory works

The steps from a request in the chat to a live site. Blue steps are done by people; green steps are automated by the factory.

```mermaid
flowchart TD
    classDef manual fill:#dbeafe,stroke:#2563eb,color:#1e3a8a
    classDef auto fill:#dcfce7,stroke:#16a34a,color:#14532d

    setup["Set up the site's GitLab project:<br/>protect main, add AWS variables, bootstrap CDK"]:::manual
    ask["Ask in the chat<br/>(a new site, a change, feedback or a review)"]:::manual

    manager["Site Manager<br/>reads the request and finds the site"]:::auto
    plan["Site Planner<br/>writes the plan"]:::auto
    approve{"Approve the plan?"}:::manual

    build["Site Builder<br/>writes code, runs the checks,<br/>fixes problems it sees in screenshots"]:::auto
    mr["Opens or updates the merge request"]:::auto

    review["Review requested?"]:::manual
    reviewer["MR Reviewer and Security Auditor<br/>run CI, rate the risk, post a comment"]:::auto

    feedback{"More feedback?"}:::manual
    iterate["Quick iteration<br/>Site Builder pushes a commit to the open merge request"]:::auto

    merge["A Maintainer merges in GitLab<br/>(the factory never merges)"]:::manual
    deploy["GitLab CI builds and deploys<br/>to AWS through CDK"]:::auto
    live(["Site is live"])

    setup --> ask --> manager
    manager -->|"new site or planned change"| plan --> approve
    approve -->|"no, revise"| plan
    approve -->|"yes"| build --> mr
    manager -->|"review an MR"| reviewer
    mr --> review
    review -->|"yes"| reviewer --> feedback
    review -->|"no"| feedback
    feedback -->|"yes"| iterate --> mr
    feedback -->|"no"| merge --> deploy --> live
```

## Notes

- **Developers' merge requests:** the factory can push a quick fix to one, but only when someone asks for it in the chat. It uses the same quick-iteration step, adds a commit to the developer's branch and posts a comment explaining the change.
- **Custom domains, certificates and DNS** depend on the site, so they aren't in the diagram. A person creates the ACM certificate and the DNS record (for example a Cloudflare CNAME pointing to CloudFront). The factory changes the site's infrastructure code that uses them.
